/** Fill only the facts osfacts marked unreadable from one answer of the opt-in
 *  `osfacts-privileged` helper.
 *
 * The helper answers a host-wide V2 snapshot over a unix socket. It is a
 * second OPINION, never an overlay: a value osfacts read itself is never
 * replaced, and a helper row applies only when the pid AND its start time
 * match — a recycled pid must not inherit the old process's cwd or sockets.
 *
 * Pure: the caller owns the socket, the reuse window and the failure policy.
 * Input rows are never mutated.
 */
import type {
  Pid,
  Process,
  UnclaimedListener,
  UnclaimedListenerId,
} from "drishti-common";
import type { SnapshotReading } from "osfacts-client";

/** The provenance string a recovered row carries, same shape as `/bin/ps`. */
export const PRIVILEGED_COMMAND = "osfacts-privileged";

/** The fixed path the shipped systemd unit binds. */
export const OSFACTS_PRIVILEGED_SOCKET =
  "/run/osfacts-privileged/snapshot.sock";

/** osfacts caps its own display strings; a recovered cwd must read the same. */
export const PROCESS_FACT_MAX = 200;
export function truncateFact(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** The identity of one listening socket across both readings. Two sockets can
 *  share it (SO_REUSEPORT, two pids), so it names a socket, not an owner. */
export function listenerKey(
  uid: number | null | undefined,
  address: string,
  port: number,
): UnclaimedListenerId {
  return `${uid ?? "-"}:${address}:${port}`;
}

/** The listener set of a reading — what the reuse window compares. */
export function readingListenerKeys(
  reading: SnapshotReading,
): Set<UnclaimedListenerId> {
  return new Set(
    reading.ports.map((row) =>
      listenerKey(row.uid, row.address, row.port),
    ),
  );
}

export function sameListenerKeys(
  a: ReadonlySet<UnclaimedListenerId>,
  b: ReadonlySet<UnclaimedListenerId>,
): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

export interface PrivilegedMerge {
  processes: Map<Pid, Process>;
  unclaimedListeners: Map<UnclaimedListenerId, UnclaimedListener>;
}

export function mergePrivilegedProcessFacts(
  processes: ReadonlyMap<Pid, Process>,
  unclaimedListeners: ReadonlyMap<UnclaimedListenerId, UnclaimedListener>,
  reading: SnapshotReading,
): PrivilegedMerge {
  const starts = new Map(
    reading.startTimes.map(({ pid, startUnixUs }) => [pid, startUnixUs / 1000]),
  );
  const cwds = new Map(reading.cwds.map(({ pid, cwd }) => [pid, cwd]));
  // A `U` row from the helper means the helper could not read that facet
  // either; the process keeps osfacts' honest marker.
  const helperBlind = new Map<Pid, Set<"cwd" | "ports">>();
  for (const { pid, facet } of reading.unreadable) {
    if (facet !== "cwd" && facet !== "ports") continue;
    const facets = helperBlind.get(pid) ?? new Set();
    facets.add(facet);
    helperBlind.set(pid, facets);
  }
  const helperUnclaimed = new Set<UnclaimedListenerId>();
  const helperClaims = new Map<
    Pid,
    Array<{ uid: number | null; address: string; port: number }>
  >();
  for (const row of reading.ports) {
    if (row.status === "unclaimed") {
      helperUnclaimed.add(listenerKey(row.uid, row.address, row.port));
      continue;
    }
    const claims = helperClaims.get(row.pid) ?? [];
    claims.push({
      uid: row.uid ?? null,
      address: row.address,
      port: row.port,
    });
    helperClaims.set(row.pid, claims);
  }
  // The helper's own ports source can be blind (stage 1 emits
  // `E proc_self_fdinfo ports …` when it cannot learn the socket mount).
  // An empty `L` set then means "not read", not "none".
  const helperPortsBlind = reading.errors.some(
    ({ facet }) => facet === "ports",
  );

  // Every listener the CURRENT unprivileged reading still lists, claimed or
  // not. A helper answer may be seconds old; a socket gone since then is not
  // a fact about the process today.
  const currentListeners = new Set<UnclaimedListenerId>(
    unclaimedListeners.keys(),
  );
  for (const process of processes.values())
    for (const listener of process.listeners)
      currentListeners.add(
        listenerKey(listener.uid, listener.address, listener.port),
      );

  const mergedProcesses = new Map<Pid, Process>();
  const mergedUnclaimed = new Map(unclaimedListeners);

  for (const [pid, process] of processes) {
    const helperStart = starts.get(pid);
    const identityMatches =
      helperStart !== undefined &&
      process.startedAtMs !== null &&
      helperStart === process.startedAtMs;
    if (!identityMatches) {
      mergedProcesses.set(pid, process);
      continue;
    }

    const blind = helperBlind.get(pid);
    const cwdUnreadable = process.unreadable.some(
      (fact) => fact.facet === "cwd",
    );
    const portsUnreadable = process.unreadable.some(
      (fact) => fact.facet === "ports",
    );

    const cwd = cwds.get(pid);
    const fillCwd =
      cwdUnreadable && !blind?.has("cwd") && cwd !== undefined;

    let listeners = process.listeners;
    let fillPorts = false;
    if (portsUnreadable && !blind?.has("ports") && !helperPortsBlind) {
      // The helper read this process's ports. Zero listeners is an answer:
      // drop the marker and record provenance even when nothing attaches.
      fillPorts = true;
      const held = new Set(
        listeners.map((listener) =>
          listenerKey(listener.uid, listener.address, listener.port),
        ),
      );
      const attached = (helperClaims.get(pid) ?? []).filter((claim) => {
        const key = listenerKey(claim.uid, claim.address, claim.port);
        return currentListeners.has(key) && !held.has(key);
      });
      if (attached.length > 0) {
        listeners = [...listeners, ...attached];
        for (const claim of attached) {
          const key = listenerKey(claim.uid, claim.address, claim.port);
          // Two sockets can share one key; the helper says one is still
          // unclaimed, so the unclaimed fact stays.
          if (!helperUnclaimed.has(key)) mergedUnclaimed.delete(key);
        }
      }
    }

    if (!fillCwd && !fillPorts) {
      mergedProcesses.set(pid, process);
      continue;
    }

    mergedProcesses.set(pid, {
      ...process,
      cwd: fillCwd ? truncateFact(cwd!, PROCESS_FACT_MAX) : process.cwd,
      listeners,
      fallbacks: [
        ...process.fallbacks,
        ...(fillCwd
          ? [{ facet: "cwd" as const, command: PRIVILEGED_COMMAND }]
          : []),
        ...(fillPorts
          ? [{ facet: "ports" as const, command: PRIVILEGED_COMMAND }]
          : []),
      ],
      unreadable: process.unreadable.filter(
        ({ facet }) =>
          !(fillCwd && facet === "cwd") && !(fillPorts && facet === "ports"),
      ),
    });
  }

  return {
    processes: mergedProcesses,
    unclaimedListeners: mergedUnclaimed,
  };
}
