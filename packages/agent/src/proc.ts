/** Cross-platform host observation through osfacts V2.
 *
 * osfacts is authoritative for process identity, sockets, and host telemetry.
 * On Darwin, Apple's privileged ps recovers only per-process CPU/RSS facts
 * osfacts explicitly marks unreadable; it never overwrites readable facts.
 * Node's os module is used only for host identity and OS selection.
 *
 * osfacts-client's spawning verbs are Effects (juspay/osfacts#5), so this module
 * carries the agent's TWO osfacts run edges — one per fact family, in
 * `processFrame` and `hostFrame` below. They are here and not higher because
 * `ProcReader` feeds the reactor's `source({ read })`, whose `read` is
 * `() => Promise<T>` by design; pushing the Effects up would only relocate the
 * run, not remove it, and would put two Promise faces on the same reader.
 */

import { Effect } from "effect";
import { hostname, platform } from "node:os";
import {
  host as readOsfactsHost,
  type HostReading,
  OsfactsParseError,
  OsfactsSpawnError,
  OsfactsVersionError,
  privilegedSnapshot,
  type SnapshotReading,
  type UnreadableFacet,
  snapshotHost,
} from "osfacts-client";
import type {
  CoreId,
  CpuCore,
  IfaceName,
  NetInterface,
  Pid,
  Process,
  SourceErrorFact,
  SystemInfo,
  UnclaimedListener,
  UnclaimedListenerId,
} from "drishti-common";
import {
  OsfactsSourceError,
  osfactsSourceStatus,
} from "drishti-common/source-errors";
import {
  DARWIN_PS_PATH,
  type ProcessUsage,
  readDarwinProcessUsage,
} from "./darwinPs";
import {
  mergePrivilegedProcessFacts,
  OSFACTS_PRIVILEGED_SOCKET,
  PRIVILEGED_COMMAND,
} from "./privilegedProcessFacts";
import {
  listenerKey,
  PROCESS_FACT_MAX,
  truncateFact,
} from "./processFacts";
import { recoverUnreadableProcessUsage } from "./processUsageFallback";

type RawSystemInfo = Omit<
  SystemInfo,
  "pollIntervalMs" | "cpuPct" | "coreCount"
>;

export interface HostFrame {
  system: RawSystemInfo;
  cpuCores: Map<CoreId, CpuCore>;
  networkInterfaces: Map<IfaceName, NetInterface>;
  sourceErrors: SourceErrorFact[];
}

/** A `Process` row still under construction: `listeners` stays MUTABLE while
 *  the ports pass attributes sockets to it. The wire type's array is readonly
 *  (Effect Schema decodes arrays readonly), and a mutable array is assignable
 *  to a readonly one — so a draft is a `Process` the moment it is handed out. */
type ProcessDraft = Omit<Process, "listeners"> & {
  listeners: Array<Process["listeners"][number]>;
};

export interface ProcessFrame {
  processes: Map<Pid, Process>;
  unclaimedListeners: Map<UnclaimedListenerId, UnclaimedListener>;
  sourceErrors: SourceErrorFact[];
}

export interface ProcessBaseline {
  takenMs: number;
  cpuTimes: Map<Pid, number>;
}

export interface ProcReader {
  os: SystemInfo["os"];
  readSystem: () => Promise<RawSystemInfo>;
  readProcesses: () => Promise<Map<Pid, Process>>;
  readUnclaimedListeners: () => Promise<
    Map<UnclaimedListenerId, UnclaimedListener>
  >;
  readSourceErrors: () => Promise<Map<string, SourceErrorFact>>;
  readCpuCores: () => Promise<Map<CoreId, CpuCore>>;
  readNetwork: () => Promise<Map<IfaceName, NetInterface>>;
  /**
   * Snapshot rate baselines for durable ring persistence (W2.4). Optional on
   * test doubles that do not own rate state.
   */
  exportBaselines?: () => import("./ringBaselines").RingBaselines;
  /** Restore rate baselines after boot from the durable ring. */
  importBaselines?: (
    baselines: import("./ringBaselines").RingBaselines,
  ) => void;
}

export interface NetCounters {
  rxBytes: number;
  txBytes: number;
}

export interface CpuCounters {
  userUs: number;
  systemUs: number;
  idleUs: number;
  otherUs: number;
  model: string;
  frequencyMhz: number | null;
}

export function computeNetThroughput(
  prev: ReadonlyMap<string, NetCounters>,
  cur: ReadonlyMap<string, NetCounters>,
  winSec: number,
): Map<IfaceName, NetInterface> {
  const out = new Map<IfaceName, NetInterface>();
  for (const [name, current] of cur) {
    if (name === "lo" || name === "lo0") continue;
    const previous = prev.get(name);
    const rxRate =
      previous && winSec > 0
        ? Math.max(0, (current.rxBytes - previous.rxBytes) / winSec)
        : 0;
    const txRate =
      previous && winSec > 0
        ? Math.max(0, (current.txBytes - previous.txBytes) / winSec)
        : 0;
    out.set(name, {
      ...current,
      rxRate: Math.round(rxRate),
      txRate: Math.round(txRate),
    });
  }
  return out;
}

export function computeCpuUsage(
  prev: ReadonlyMap<number, CpuCounters>,
  cur: ReadonlyMap<number, CpuCounters>,
): Map<CoreId, CpuCore> {
  const out = new Map<CoreId, CpuCore>();
  for (const [core, current] of cur) {
    const previous = prev.get(core);
    let usagePct = 0;
    if (previous) {
      const idleDelta = current.idleUs - previous.idleUs;
      const totalDelta =
        current.userUs +
        current.systemUs +
        current.idleUs +
        current.otherUs -
        (previous.userUs +
          previous.systemUs +
          previous.idleUs +
          previous.otherUs);
      if (totalDelta > 0)
        usagePct = (1 - Math.max(0, idleDelta) / totalDelta) * 100;
    }
    out.set(core, {
      usagePct: Math.round(Math.max(0, Math.min(100, usagePct)) * 10) / 10,
      speedMHz: current.frequencyMhz,
      model: current.model,
    });
  }
  return out;
}

function sourceErrorsFromReading(
  reading: SnapshotReading | HostReading,
  operation: SourceErrorFact["operation"],
  source?: string,
): SourceErrorFact[] {
  return reading.errors.map(({ source: rowSource, facet, code }) => ({
    operation,
    source: source ?? rowSource,
    facet,
    code,
  }));
}

function readingListenerKeys(
  reading: SnapshotReading,
): Set<UnclaimedListenerId> {
  return new Set(
    reading.ports.map(({ uid, address, port }) =>
      listenerKey(uid, address, port),
    ),
  );
}

function sameListenerKeys(
  a: ReadonlySet<UnclaimedListenerId>,
  b: ReadonlySet<UnclaimedListenerId>,
): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

export function processesFromOsfacts(
  reading: SnapshotReading,
  cpuPct: ReadonlyMap<Pid, number> = new Map(),
): ProcessFrame {
  // A DRAFT row while the frame is assembled: the wire `Process` has a readonly
  // `listeners` (Effect Schema decodes arrays readonly), but the ports pass below
  // attributes sockets to already-built rows. The draft widens exactly that one
  // field back to mutable; every draft is still a valid `Process` on the way out.
  const processes = new Map<Pid, ProcessDraft>();
  const memory = new Map(reading.memory.map((row) => [row.pid, row.rssBytes]));
  const starts = new Map(
    reading.startTimes.map((row) => [row.pid, row.startUnixUs / 1000]),
  );
  const users = new Map(
    reading.uids.map(({ pid, uid }) => [pid, uid === 0 ? "root" : String(uid)]),
  );
  const cwds = new Map(reading.cwds.map(({ pid, cwd }) => [pid, cwd]));
  const statuses = new Map(reading.statuses.map((row) => [row.pid, row]));
  const commands = new Map(
    reading.argv.map(({ pid, argv }) => [
      pid,
      truncateFact(argv.join(" "), PROCESS_FACT_MAX),
    ]),
  );
  const unreadable = new Map<
    Pid,
    Array<{
      facet: UnreadableFacet;
      errno: string;
    }>
  >();
  for (const row of reading.unreadable) {
    const facts = unreadable.get(row.pid) ?? [];
    facts.push({ facet: row.facet, errno: row.errno });
    unreadable.set(row.pid, facts);
  }

  for (const row of reading.procs) {
    const status = statuses.get(row.pid);
    processes.set(row.pid, {
      name: row.name,
      command: commands.get(row.pid) || row.name,
      cpuPct: cpuPct.get(row.pid) ?? 0,
      user: users.get(row.pid) ?? "",
      cwd: cwds.has(row.pid)
        ? truncateFact(cwds.get(row.pid)!, PROCESS_FACT_MAX)
        : null,
      state: status?.state ?? null,
      nice: status?.nice ?? null,
      threads: status?.threads ?? null,
      ppid: row.ppid,
      rssBytes: memory.get(row.pid) ?? null,
      startedAtMs: starts.get(row.pid) ?? null,
      listeners: [],
      fallbacks: [],
      unreadable: unreadable.get(row.pid) ?? [],
    });
  }
  for (const row of reading.unreadable) {
    if (!processes.has(row.pid))
      processes.set(row.pid, {
        name: "",
        command: "",
        cpuPct: cpuPct.get(row.pid) ?? 0,
        user: users.get(row.pid) ?? "",
        cwd: cwds.get(row.pid) ?? null,
        state: statuses.get(row.pid)?.state ?? null,
        nice: statuses.get(row.pid)?.nice ?? null,
        threads: statuses.get(row.pid)?.threads ?? null,
        ppid: 0,
        rssBytes: memory.get(row.pid) ?? null,
        startedAtMs: starts.get(row.pid) ?? null,
        listeners: [],
        fallbacks: [],
        unreadable: unreadable.get(row.pid) ?? [],
      });
  }

  const unclaimedListeners = new Map<
    UnclaimedListenerId,
    UnclaimedListener
  >();
  for (const row of reading.ports) {
    if (row.status === "claimed") {
      const process = processes.get(row.pid);
      if (process)
        process.listeners.push({
          uid: row.uid ?? null,
          port: row.port,
          address: row.address,
        });
      continue;
    }
    const uid = row.uid ?? null;
    const key = listenerKey(uid, row.address, row.port);
    unclaimedListeners.set(key, { uid, port: row.port, address: row.address });
  }
  return {
    processes,
    unclaimedListeners,
    sourceErrors: sourceErrorsFromReading(reading, "snapshot"),
  };
}

export interface HostBaseline {
  takenMs: number;
  cpus: Map<number, CpuCounters>;
  networks: Map<string, NetCounters>;
}

export function hostFromOsfacts(
  reading: HostReading,
  previous: HostBaseline | undefined,
  takenMs: number,
  os: SystemInfo["os"],
  hostName: string,
): { frame: HostFrame; baseline: HostBaseline } {
  const sourceErrors = sourceErrorsFromReading(reading, "host");
  const requireHostFact = <T>(value: T | undefined, name: string): T => {
    if (value !== undefined) return value;
    if (reading.errors.length > 0)
      throw new OsfactsSourceError({
        operation: "host",
        errors: reading.errors.map(({ source, facet, code }) => ({
          source,
          facet,
          code,
        })),
      });
    throw new Error(`osfacts host response omitted requested ${name} fact`);
  };
  const load = requireHostFact(reading.load, "load");
  const memory = requireHostFact(reading.memory, "memory");
  const swap = requireHostFact(reading.swap, "swap");
  const uptimeUs = requireHostFact(reading.uptimeUs, "uptime");
  const disk = requireHostFact(
    reading.disks.find(({ mount }) => mount === "/"),
    "root disk",
  );

  const cpus = new Map<number, CpuCounters>(
    reading.cpus.map(
      ({ core, userUs, systemUs, idleUs, otherUs, model, frequencyMhz }) => [
        core,
        { userUs, systemUs, idleUs, otherUs, model, frequencyMhz },
      ],
    ),
  );
  const networks = new Map<string, NetCounters>(
    reading.networks.map(({ name, rxBytes, txBytes }) => [
      name,
      { rxBytes, txBytes },
    ]),
  );
  const winSec = previous ? (takenMs - previous.takenMs) / 1000 : 0;
  const frame: HostFrame = {
    system: {
      loadAvg: [load.one, load.five, load.fifteen],
      memUsed: memory.totalBytes - memory.availableBytes,
      memTotal: memory.totalBytes,
      swapUsed: swap.usedBytes,
      swapTotal: swap.totalBytes,
      diskUsed: disk.totalBytes - disk.freeBytes,
      diskTotal: disk.totalBytes,
      uptime: uptimeUs / 1_000_000,
      os,
      hostname: hostName,
    },
    cpuCores: computeCpuUsage(previous?.cpus ?? new Map(), cpus),
    networkInterfaces: computeNetThroughput(
      previous?.networks ?? new Map(),
      networks,
      winSec,
    ),
    sourceErrors,
  };
  return { frame, baseline: { takenMs, cpus, networks } };
}

/** The two injectable osfacts seams, stated as `typeof` the verbs they stand in
 *  for so a client API change lands here as a type error rather than as a
 *  double that has quietly drifted from the thing it doubles. Both are
 *  Effect-returning since juspay/osfacts#5: a double must hand back an Effect,
 *  and a Promise-returning one no longer compiles. */
export type SnapshotHost = typeof snapshotHost;
export type ReadHost = typeof readOsfactsHost;
export type ReadDarwinProcessUsage = typeof readDarwinProcessUsage;
export type ReadPrivilegedSnapshot = typeof privilegedSnapshot;

/** One helper outcome. `reading: null` is a remembered failure or an absent
 *  helper; `errors` is what the status list shows either way. */
interface PrivilegedAnswer {
  reading: SnapshotReading | null;
  errors: SourceErrorFact[];
}

/** One osfacts subprocess per fact family per cache window. The independently
 * polled surface collections share the same atomic V2 reading rather than
 * racing three host subprocesses and computing rates from mismatched frames. */
export function createOsfactsReader(
  bin: string,
  os: SystemInfo["os"],
  hostName: string,
  readSnapshot: SnapshotHost = snapshotHost,
  readHost: ReadHost = readOsfactsHost,
  now: () => number = Date.now,
  readDarwinUsage: ReadDarwinProcessUsage = readDarwinProcessUsage,
  readPrivileged: ReadPrivilegedSnapshot = privilegedSnapshot,
): ProcReader {
  const maxAgeMs = 1_000;
  let processCache:
    | { takenMs: number; promise: Promise<ProcessFrame> }
    | undefined;
  let hostCache: { takenMs: number; promise: Promise<HostFrame> } | undefined;
  let processBaseline: ProcessBaseline | undefined;
  let hostBaseline: HostBaseline | undefined;

  // The helper is a host-wide ask, so its answer is reused across polls while
  // it is young and the listener set has not moved. One ask per window
  // whatever the outcome: a failure is remembered for the same 10 s and keeps
  // being reported rather than retried on every poll.
  const PRIVILEGED_REUSE_MS = 10_000;
  let privilegedCache:
    | { takenMs: number; answer: Promise<PrivilegedAnswer> }
    | undefined;

  const askPrivileged = async (): Promise<PrivilegedAnswer> => {
    try {
      const reading = await Effect.runPromise(
        readPrivileged(OSFACTS_PRIVILEGED_SOCKET),
      );
      return { reading, errors: helperSourceErrors(reading) };
    } catch (error) {
      return privilegedFailureAnswer(error);
    }
  };

  const privilegedAnswer = async (
    reading: SnapshotReading,
    takenMs: number,
  ): Promise<PrivilegedAnswer> => {
    const currentKeys = readingListenerKeys(reading);
    if (
      privilegedCache !== undefined &&
      takenMs - privilegedCache.takenMs < PRIVILEGED_REUSE_MS
    ) {
      const cached = await privilegedCache.answer;
      // A remembered failure is reported again without a retry; a successful
      // answer is reused only while the listener set holds.
      if (
        cached.reading === null ||
        sameListenerKeys(readingListenerKeys(cached.reading), currentKeys)
      )
        return cached;
    }
    const answer = askPrivileged();
    privilegedCache = { takenMs, answer };
    return answer;
  };

  // Assembled in one literal rather than mutated field by field: the ring
  // schema's `process` / `host` are `Schema.optionalKey`, whose decoded fields
  // are readonly — and an ABSENT key is the shape `NO_BASELINES` means, so
  // spreading a conditional `{}` says exactly that.
  const exportBaselines = (): import("./ringBaselines").RingBaselines => ({
    ...(processBaseline === undefined
      ? {}
      : {
          process: {
            takenMs: processBaseline.takenMs,
            cpuTimes: [...processBaseline.cpuTimes.entries()],
          },
        }),
    ...(hostBaseline === undefined
      ? {}
      : {
          host: {
            takenMs: hostBaseline.takenMs,
            cpus: [...hostBaseline.cpus.entries()],
            networks: [...hostBaseline.networks.entries()],
          },
        }),
  });

  const importBaselines = (
    baselines: import("./ringBaselines").RingBaselines,
  ): void => {
    if (baselines.process !== undefined) {
      processBaseline = {
        takenMs: baselines.process.takenMs,
        cpuTimes: new Map(baselines.process.cpuTimes),
      };
    }
    if (baselines.host !== undefined) {
      hostBaseline = {
        takenMs: baselines.host.takenMs,
        cpus: new Map(baselines.host.cpus),
        networks: new Map(baselines.host.networks),
      };
    }
  };

  const processFrame = (): Promise<ProcessFrame> => {
    const takenMs = now();
    if (processCache && takenMs - processCache.takenMs < maxAgeMs)
      return processCache.promise;
    // No capability gate: Darwin runs ps on every fresh process poll beside
    // osfacts. The ps child budget is short so a hang cannot stall the frame;
    // rejection keeps the osfacts frame and publishes enrichment status into
    // the same sourceErrors receptacle osfacts partial failures use.
    type NativeCensus = {
      usage: Map<Pid, ProcessUsage>;
      errors: SourceErrorFact[];
    };
    const nativeCensus: Promise<NativeCensus> =
      os === "darwin"
        ? readDarwinUsage()
            .then(
              (usage): NativeCensus => ({
                usage,
                errors: [],
              }),
            )
            .catch((error: unknown): NativeCensus => {
              const code = enrichmentFailureCode(error);
              return {
                usage: new Map(),
                errors: [
                  {
                    operation: "snapshot",
                    source: DARWIN_PS_PATH,
                    facet: "cpu_time",
                    code,
                  },
                  {
                    operation: "snapshot",
                    source: DARWIN_PS_PATH,
                    facet: "mem",
                    code,
                  },
                ],
              };
            })
        : Promise.resolve({ usage: new Map(), errors: [] });
    // RUN EDGE (snapshot). `readSnapshot` describes a spawn; nothing forks
    // until this runs it, and running it HERE — inside the cache-window guard,
    // once — is what keeps "one osfacts subprocess per fact family per window"
    // true. `runPromise` rejects with the client's failure VALUE, so the
    // tagged `OsfactsClientError` reaches `readSourceErrors` below exactly as
    // the old rejection did, unwrapped.
    const promise = Promise.all([
      Effect.runPromise(
        readSnapshot(bin, {
          procs: true,
          ports: true,
          mem: true,
          startTime: true,
          cpuTime: true,
          uid: true,
          cwd: true,
          status: true,
          argv: true,
        }),
      ),
      nativeCensus,
    ]).then(async ([reading, census]) => {
      const current = new Map<Pid, number>(
        reading.cpuTimes.map(({ pid, cpuTimeUs }) => [pid, cpuTimeUs]),
      );
      const cpuPct = new Map<Pid, number>();
      const elapsedUs = processBaseline
        ? (takenMs - processBaseline.takenMs) * 1000
        : 0;
      for (const [pid, cpuTimeUs] of current) {
        const previous = processBaseline?.cpuTimes.get(pid);
        const pct =
          previous === undefined || elapsedUs <= 0
            ? 0
            : Math.max(0, ((cpuTimeUs - previous) / elapsedUs) * 100);
        cpuPct.set(pid, Math.round(pct * 10) / 10);
      }
      processBaseline = { takenMs, cpuTimes: current };
      const base = processesFromOsfacts(reading, cpuPct);
      const canFill = [...base.processes.values()].some((process) =>
        process.unreadable.some(
          ({ facet }) => facet === "cwd" || facet === "ports",
        ),
      );
      const privileged: PrivilegedAnswer =
        os === "linux" && canFill
          ? await privilegedAnswer(reading, takenMs)
          : { reading: null, errors: [] };
      const merged =
        privileged.reading === null
          ? base
          : mergePrivilegedProcessFacts(
              base.processes,
              base.unclaimedListeners,
              privileged.reading,
            );
      // Recovery is a Darwin sequence step. Linux keeps the pure osfacts map
      // (with the privileged merge already applied above).
      const processes =
        os === "darwin"
          ? recoverUnreadableProcessUsage(
              base.processes,
              census.usage,
              base.sourceErrors,
              DARWIN_PS_PATH,
            )
          : merged.processes;
      return {
        processes,
        unclaimedListeners: merged.unclaimedListeners,
        sourceErrors: [
          ...base.sourceErrors,
          ...census.errors,
          ...privileged.errors,
        ],
      };
    });
    processCache = { takenMs, promise };
    return promise;
  };

  const hostFrame = (): Promise<HostFrame> => {
    const takenMs = now();
    if (hostCache && takenMs - hostCache.takenMs < maxAgeMs)
      return hostCache.promise;
    // RUN EDGE (host) — the snapshot edge's twin, for the same reason.
    // `hostFromOsfacts` stays OUTSIDE the Effect deliberately: it throws
    // `OsfactsSourceError`, which `readSourceErrors` recovers by reading the
    // message marker. Folded in as an `Effect.map` that throw would become a
    // DEFECT and reach the caller wrapped, and the marker read would go blind.
    const promise = Effect.runPromise(
      readHost(bin, {
        load: true,
        mem: true,
        cpu: true,
        net: true,
        disk: true,
      }),
    ).then((reading) => {
      const mapped = hostFromOsfacts(
        reading,
        hostBaseline,
        takenMs,
        os,
        hostName,
      );
      hostBaseline = mapped.baseline;
      return mapped.frame;
    });
    hostCache = { takenMs, promise };
    return promise;
  };

  const readSourceErrors = async (): Promise<Map<string, SourceErrorFact>> => {
    const settled = await Promise.allSettled([processFrame(), hostFrame()]);
    const facts: SourceErrorFact[] = [];
    for (const result of settled) {
      if (result.status === "fulfilled") {
        facts.push(...result.value.sourceErrors);
        continue;
      }
      const status = osfactsSourceStatus(result.reason);
      if (status === null) continue;
      for (const error of status.errors) {
        const operation = status.operation === "host" ? "host" : "snapshot";
        facts.push({ operation, ...error });
      }
    }
    return new Map(
      facts.map((fact) => [
        `${fact.operation}:${fact.source}:${fact.facet}:${fact.code}`,
        fact,
      ]),
    );
  };

  return {
    os,
    readSystem: async () => (await hostFrame()).system,
    readProcesses: async () => (await processFrame()).processes,
    readUnclaimedListeners: async () =>
      (await processFrame()).unclaimedListeners,
    readSourceErrors,
    readCpuCores: async () => (await hostFrame()).cpuCores,
    readNetwork: async () => (await hostFrame()).networkInterfaces,
    exportBaselines,
    importBaselines,
  };
}

/** The helper's own `E` rows (e.g. its ports source was blind) are failures
 *  the user can act on; they join the same status list under the helper's
 *  name, with the helper's facet and code. */
function helperSourceErrors(reading: SnapshotReading): SourceErrorFact[] {
  return sourceErrorsFromReading(reading, "snapshot", PRIVILEGED_COMMAND);
}

/** The helper is optional. A missing socket means "not installed" and is not
 *  an error; every other failure is one named source error for each facet the
 *  helper could have filled. */
function privilegedFailureAnswer(error: unknown): PrivilegedAnswer {
  const code = privilegedFailureCode(error);
  if (code === null) return { reading: null, errors: [] };
  return {
    reading: null,
    errors: [
      {
        operation: "snapshot",
        source: PRIVILEGED_COMMAND,
        facet: "cwd",
        code,
      },
      {
        operation: "snapshot",
        source: PRIVILEGED_COMMAND,
        facet: "ports",
        code,
      },
    ],
  };
}

function privilegedFailureCode(error: unknown): string | null {
  if (error instanceof OsfactsVersionError) return "VERSION";
  if (error instanceof OsfactsParseError) return "PARSE";
  if (error instanceof OsfactsSpawnError) {
    const code = objectErrorCode(error.cause);
    if (code !== undefined) {
      // Not installed is the off switch, not a failure.
      return code === "ENOENT" ? null : code;
    }
    return "UNAVAILABLE";
  }
  return "UNAVAILABLE";
}

/** A Node-style `.code` on an unknown value, or undefined. One reader for the
 *  census command and the helper socket, so both name the same errno. */
function objectErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error))
    return undefined;
  const code = error.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

/** Prefer Node system-error codes (ENOENT, ETIMEDOUT) so the source-error
 * banner names a stable failure; fall back to one token rather than free text. */
function enrichmentFailureCode(error: unknown): string {
  return objectErrorCode(error) ?? "ENRICHMENT_FAILED";
}

export function osfactsBinPath(): string {
  const bin = process.env.DRISHTI_OSFACTS_BIN;
  if (!bin)
    throw new Error(
      "DRISHTI_OSFACTS_BIN is not set — run the Nix-wrapped drishti-agent (no PATH fallback)",
    );
  return bin;
}

export function createProcReader(): ProcReader {
  const raw = platform();
  const os: SystemInfo["os"] =
    raw === "linux" ? "linux" : raw === "darwin" ? "darwin" : "unknown";
  if (os === "unknown")
    throw new Error(`osfacts is unsupported on platform ${raw}`);
  return createOsfactsReader(osfactsBinPath(), os, hostname());
}
