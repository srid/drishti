import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osfactsSourceStatus } from "drishti-common/source-errors";
import {
  OsfactsParseError,
  OsfactsSpawnError,
  OsfactsVersionError,
  parseHostOutput,
  parseSnapshotOutput,
  privilegedSnapshot,
} from "osfacts-client";
import {
  computeCpuUsage,
  computeNetThroughput,
  createOsfactsReader,
  createProcReader,
  hostFromOsfacts,
  processesFromOsfacts,
} from "./proc";

const snapshotFixture = [
  "V\t2",
  "P\t1\t0\tinit",
  "P\t42\t1\tserver",
  "M\t42\t8192",
  "S\t42\t1700000000123456",
  "C\t42\t1000000",
  "UID\t1\t0",
  "UID\t42\t1000",
  'CWD\t42\t"/srv/app"',
  "STAT\t1\tS\t0\t-",
  "STAT\t42\tR\t5\t8",
  'ARGV\t42\t["/usr/bin/server","--listen","8080"]',
  "L\tclaimed\t42\t1000\t8080\t00000000",
  "L\tunclaimed\t-\t81\t22\t00000000",
  "U\t42\tports\tEACCES",
  "U\t99\tproc\tEPERM",
  "U\t99\tcwd\tEACCES",
  "",
].join("\n");

const hostFixture = [
  "V\t2",
  "HLOAD\t1.25\t0.75\t0.5",
  "HMEM\t10000\t4000",
  "HSWAP\t2000\t500",
  "HUP\t123000000",
  'HCPU\t0\t100\t50\t850\t0\t"Test CPU"\t2400',
  'HCPU\t1\t200\t100\t700\t0\t"Test CPU"\t2400',
  "HNET\tlo\t100\t100",
  "HNET\teth0\t1000\t2000",
  "HDISK\t/\t20000\t8000\t7000",
  "",
].join("\n");

/** The privileged seam must stay inert in tests that do not exercise it: a
 *  real seam would dial the host's `/run` socket and make the test depend on
 *  whether the helper is installed. */
const noPrivileged = () =>
  Effect.fail(
    new OsfactsSpawnError({
      message: "osfacts-privileged is not installed",
      cause: Object.assign(new Error("missing"), { code: "ENOENT" }),
    }),
  );

describe("osfacts V2 process observation", () => {
  it("maps RSS, start identity, facet errors and claimed/unclaimed listeners", () => {
    const frame = processesFromOsfacts(parseSnapshotOutput(snapshotFixture));
    expect(frame.processes.get(42)).toEqual({
      name: "server",
      command: "/usr/bin/server --listen 8080",
      cpuPct: 0,
      user: "1000",
      cwd: "/srv/app",
      state: "R",
      nice: 5,
      threads: 8,
      ppid: 1,
      rssBytes: 8192,
      startedAtMs: 1700000000123.456,
      listeners: [{ uid: 1000, port: 8080, address: "00000000" }],
      fallbacks: [],
      unreadable: [{ facet: "ports", errno: "EACCES" }],
    });
    expect(frame.processes.get(99)).toEqual({
      name: "",
      command: "",
      cpuPct: 0,
      user: "",
      cwd: null,
      state: null,
      nice: null,
      threads: null,
      ppid: 0,
      rssBytes: null,
      startedAtMs: null,
      listeners: [],
      fallbacks: [],
      unreadable: [
        { facet: "proc", errno: "EPERM" },
        { facet: "cwd", errno: "EACCES" },
      ],
    });
    expect([...frame.unclaimedListeners.values()]).toEqual([
      { uid: 81, port: 22, address: "00000000" },
    ]);
    expect(frame.processes.get(1)?.user).toBe("root");
    expect(frame.processes.get(1)?.threads).toBeNull();
  });

  it("derives process CPU percent by diffing cumulative CPU time between polls", async () => {
    const readings = [
      parseSnapshotOutput("V\t2\nP\t42\t1\tserver\nC\t42\t1000000\n"),
      parseSnapshotOutput("V\t2\nP\t42\t1\tserver\nC\t42\t1500000\n"),
    ];
    let index = 0;
    let clock = 1_000;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.sync(() => readings[index++]!),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => clock,
    );
    expect((await reader.readProcesses()).get(42)?.cpuPct).toBe(0);
    clock = 2_001;
    expect((await reader.readProcesses()).get(42)?.cpuPct).toBe(50);
  });

  it("runs Darwin ps every poll and recovers osfacts-blind CPU and RSS", async () => {
    const reading = parseSnapshotOutput(
      "V\t2\nP\t42\t1\tserver\nU\t42\tcpu_time\tEACCES\nU\t42\tmem\tEACCES\n",
    );
    let clock = 1_000;
    let psCalls = 0;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "darwin",
      "mac",
      () => Effect.succeed(reading),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => clock,
      async () => {
        psCalls++;
        return new Map([[42, { cpuPct: 23.5, rssBytes: 8_388_608 }]]);
      },
    );

    expect((await reader.readProcesses()).get(42)).toMatchObject({
      cpuPct: 23.5,
      rssBytes: 8_388_608,
      fallbacks: [
        { facet: "cpu_time", command: "/bin/ps" },
        { facet: "mem", command: "/bin/ps" },
      ],
      unreadable: [],
    });
    clock = 2_001;
    await reader.readProcesses();
    expect(psCalls).toBe(2);
  });

  it("does not invoke the Darwin fallback on Linux", async () => {
    let psCalls = 0;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "linux",
      () => Effect.succeed(parseSnapshotOutput(snapshotFixture)),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 1_000,
      async () => {
        psCalls++;
        return new Map();
      },
      noPrivileged,
    );

    await reader.readProcesses();
    expect(psCalls).toBe(0);
  });

  it("keeps the osfacts frame when Darwin ps fails and publishes enrichment status", async () => {
    const reading = parseSnapshotOutput(
      "V\t2\nP\t42\t1\tserver\nU\t42\tcpu_time\tEACCES\nU\t42\tmem\tEACCES\n",
    );
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "darwin",
      "mac",
      () => Effect.succeed(reading),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 1_000,
      async () => {
        throw Object.assign(new Error("ps unavailable"), { code: "ENOENT" });
      },
    );

    expect((await reader.readProcesses()).get(42)).toMatchObject({
      cpuPct: 0,
      rssBytes: null,
      unreadable: [
        { facet: "cpu_time", errno: "EACCES" },
        { facet: "mem", errno: "EACCES" },
      ],
    });
    expect([...(await reader.readSourceErrors()).values()]).toEqual(
      expect.arrayContaining([
        {
          operation: "snapshot",
          source: "/bin/ps",
          facet: "cpu_time",
          code: "ENOENT",
        },
        {
          operation: "snapshot",
          source: "/bin/ps",
          facet: "mem",
          code: "ENOENT",
        },
      ]),
    );
  });

  it("recovers CPU and RSS when their whole osfacts sources fail", async () => {
    const reading = parseSnapshotOutput(
      "V\t2\nP\t42\t1\tserver\nE\ttask_info\tcpu_time\tEACCES\nE\ttask_info\tmem\tEACCES\n",
    );
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "darwin",
      "mac",
      () => Effect.succeed(reading),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 1_000,
      async () =>
        new Map([[42, { cpuPct: 11.5, rssBytes: 16_777_216 }]]),
    );

    expect((await reader.readProcesses()).get(42)).toMatchObject({
      cpuPct: 11.5,
      rssBytes: 16_777_216,
    });
  });

  it("keeps the compact name while restoring argv with the historic 200-char cap", () => {
    const argument = "x".repeat(220);
    const reading = parseSnapshotOutput(
      `V\t2\nP\t42\t1\tserver\nARGV\t42\t${JSON.stringify(["/usr/bin/server", argument])}\n`,
    );
    const process = processesFromOsfacts(reading).processes.get(42)!;
    expect(process.name).toBe("server");
    expect(process.command).toHaveLength(200);
    expect(process.command.endsWith("…")).toBe(true);
  });

  it("requests every OSF3/OSF6 facet and shares one atomic snapshot", async () => {
    const calls: unknown[] = [];
    const reading = parseSnapshotOutput(snapshotFixture);
    const hostReading = parseHostOutput(hostFixture);
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      // `Effect.sync`, not a plain closure returning `Effect.succeed`: the
      // record now happens when the reader RUNS the description, so this
      // counts spawns rather than descriptions built.
      (bin, facets) =>
        Effect.sync(() => {
          calls.push({ bin, facets });
          return reading;
        }),
      () => Effect.succeed(hostReading),
      () => 10,
      async () => new Map(),
      noPrivileged,
    );
    await Promise.all([
      reader.readProcesses(),
      reader.readUnclaimedListeners(),
    ]);
    expect(calls).toEqual([
      {
        bin: "/nix/store/osfacts/bin/osfacts",
        facets: {
          procs: true,
          ports: true,
          mem: true,
          startTime: true,
          cpuTime: true,
          uid: true,
          cwd: true,
          status: true,
          argv: true,
        },
      },
    ]);
  });

  it("keeps listener observation when pid attribution is permission-blind", async () => {
    const reader = createProcReader();
    if (reader.os !== "linux") return;
    const [processes, unclaimed] = await Promise.all([
      reader.readProcesses(),
      reader.readUnclaimedListeners(),
    ]);
    const blind = [...processes.values()].filter((process) =>
      process.unreadable.some(
        ({ facet, errno }) =>
          facet === "ports" && (errno === "EACCES" || errno === "EPERM"),
      ),
    );
    // Normal-user Linux CI/deployments exercise the production regression.
    // Privileged runners can have no blind pids, in which case there is no
    // permission loss for OSF6 to compensate for.
    if (blind.length > 0) expect(unclaimed.size).toBeGreaterThan(0);
  });

  it("includes the host-wide Linux kernel-thread row", async () => {
    const reader = createProcReader();
    if (reader.os !== "linux") return;
    const procs = await reader.readProcesses();
    const kthreadd = procs.get(2);
    // Full Linux hosts always expose kthreadd as pid 2. Some Incus/container
    // CI hosts hide kernel threads from /proc — when the row is honestly
    // absent, skip rather than inventing a false identity (the rest of the
    // suite already covers host-wide userland observation).
    if (kthreadd === undefined) {
      expect(procs.size).toBeGreaterThan(0);
      return;
    }
    expect(kthreadd.name).toBe("kthreadd");
  });

  it("publishes surviving facts and carries partial-source status", () => {
    const reading = parseSnapshotOutput(
      "V\t2\nP\t42\t1\tserver\nE\tdarwin_tcp_pcblist\tports_unclaimed\tBLIND_OR_EMPTY\n",
    );
    const frame = processesFromOsfacts(reading);
    expect(frame.processes.get(42)?.command).toBe("server");
    expect(frame.sourceErrors).toEqual([
      {
        operation: "snapshot",
        source: "darwin_tcp_pcblist",
        facet: "ports_unclaimed",
        code: "BLIND_OR_EMPTY",
      },
    ]);
  });

  it("exposes partial errors on the status collection without rejecting facts", async () => {
    const reading = parseSnapshotOutput(
      "V\t2\nP\t42\t1\tserver\nE\tdarwin_tcp_pcblist\tports_unclaimed\tBLIND_OR_EMPTY\n",
    );
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(reading),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 10,
    );
    expect((await reader.readProcesses()).has(42)).toBe(true);
    expect([...(await reader.readSourceErrors()).values()]).toEqual([
      {
        operation: "snapshot",
        source: "darwin_tcp_pcblist",
        facet: "ports_unclaimed",
        code: "BLIND_OR_EMPTY",
      },
    ]);
  });

  /**
   * THE run edge, pinned by its one observable consequence.
   *
   * osfacts-client's spawning verbs are Effects (juspay/osfacts#5), and
   * `proc.ts` runs them with `Effect.runPromise` so `ProcReader` can stay the
   * Promise-shaped reader the reactor's `source({ read })` requires. That run
   * is only safe if it hands the client's failure through UNCHANGED: an Effect
   * runner that wrapped the failure (in a fiber-failure envelope, or in
   * anything carrying a synthesised message) would silently break
   * `readSourceErrors`, whose recovery reads a marker out of the error's own
   * message. Identity — `toBe`, not `toBeInstanceOf` — is what says the
   * rejection IS the value the verb failed with.
   *
   * And the other arm keeps answering: a snapshot read that fails must not
   * take the host aggregate's source errors down with it, which is the whole
   * reason `readSourceErrors` settles the two frames rather than awaiting them.
   */
  it("hands a failed osfacts read through the run edge as the client's own tagged error", async () => {
    const failure = new OsfactsSpawnError({
      message: "osfacts `/nix/store/osfacts/bin/osfacts` failed (ENOENT)",
    });
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.fail(failure),
      () =>
        Effect.succeed(
          parseHostOutput(`${hostFixture}E\tthermal\tcpu\tUNSUPPORTED\n`),
        ),
      () => 10,
    );

    const rejection = await reader.readProcesses().then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejection).toBe(failure);

    // Not an osfacts SOURCE error (no marker in its message), so it publishes
    // no fact — and the host arm's E row still arrives.
    expect(osfactsSourceStatus(rejection)).toBeNull();
    expect([...(await reader.readSourceErrors()).values()]).toEqual([
      {
        operation: "host",
        source: "thermal",
        facet: "cpu",
        code: "UNSUPPORTED",
      },
    ]);
  });
});

describe("osfacts V2 host observation", () => {
  it("preserves a source-error row as structured failure status", () => {
    let rejection: unknown;
    try {
      hostFromOsfacts(
        parseHostOutput("V\t2\nE\tstatfs\tdisk\tBLIND_OR_EMPTY\n"),
        undefined,
        1_000,
        "linux",
        "zest",
      );
    } catch (error) {
      rejection = error;
    }
    expect(osfactsSourceStatus(rejection)).toEqual({
      operation: "host",
      errors: [
        { source: "statfs", facet: "disk", code: "BLIND_OR_EMPTY" },
      ],
    });
  });

  it("publishes a complete host aggregate with an accompanying source error", () => {
    const reading = parseHostOutput(
      `${hostFixture}E\tthermal\tcpu\tUNSUPPORTED\n`,
    );
    const mapped = hostFromOsfacts(
      reading,
      undefined,
      1_000,
      "linux",
      "zest",
    );
    expect(mapped.frame.system.hostname).toBe("zest");
    expect(mapped.frame.sourceErrors).toEqual([
      {
        operation: "host",
        source: "thermal",
        facet: "cpu",
        code: "UNSUPPORTED",
      },
    ]);
  });

  it("maps all OSF7 host facts without native platform readers", () => {
    const mapped = hostFromOsfacts(
      parseHostOutput(hostFixture),
      undefined,
      1_000,
      "linux",
      "zest",
    );
    expect(mapped.frame.system).toEqual({
      loadAvg: [1.25, 0.75, 0.5],
      memUsed: 6000,
      memTotal: 10000,
      swapUsed: 500,
      swapTotal: 2000,
      diskUsed: 13000,
      diskTotal: 20000,
      uptime: 123,
      os: "linux",
      hostname: "zest",
    });
    expect(mapped.frame.cpuCores.get(0)).toEqual({
      usagePct: 0,
      model: "Test CPU",
      speedMHz: 2400,
    });
    expect(mapped.frame.networkInterfaces.get("eth0")).toEqual({
      rxBytes: 1000,
      txBytes: 2000,
      rxRate: 0,
      txRate: 0,
    });
    expect(mapped.frame.networkInterfaces.has("lo")).toBe(false);
  });

  it("keeps an honestly absent Apple Silicon clock nullable", () => {
    const reading = parseHostOutput(
      hostFixture.replaceAll("\t2400", "\t-"),
    );
    expect(
      hostFromOsfacts(reading, undefined, 1_000, "darwin", "mac").frame
        .cpuCores.get(0)?.speedMHz,
    ).toBeNull();
  });

  it("shares one host call across system, CPU and network projections", async () => {
    let calls = 0;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(snapshotFixture)),
      (_bin, facets) =>
        Effect.sync(() => {
          calls++;
          expect(facets).toEqual({
            load: true,
            mem: true,
            cpu: true,
            net: true,
            disk: true,
          });
          return parseHostOutput(hostFixture);
        }),
      () => 10,
    );
    await Promise.all([
      reader.readSystem(),
      reader.readCpuCores(),
      reader.readNetwork(),
    ]);
    expect(calls).toBe(1);
  });
});

describe("cumulative counter projections", () => {
  it("derives CPU busy percentage from V2 cumulative microseconds", () => {
    const previous = new Map([
      [
        0,
        {
          userUs: 100,
          systemUs: 100,
          idleUs: 800,
          otherUs: 0,
          model: "Test CPU",
          frequencyMhz: 2400,
        },
      ],
    ]);
    const current = new Map([
      [
        0,
        {
          userUs: 200,
          systemUs: 150,
          idleUs: 850,
          otherUs: 0,
          model: "Test CPU",
          frequencyMhz: 2400,
        },
      ],
    ]);
    expect(computeCpuUsage(previous, current).get(0)?.usagePct).toBe(75);
  });

  it("derives network rates and clamps reset counters", () => {
    const previous = new Map([
      ["eth0", { rxBytes: 1000, txBytes: 2000 }],
    ]);
    expect(
      computeNetThroughput(
        previous,
        new Map([["eth0", { rxBytes: 1200, txBytes: 1900 }]]),
        2,
      ).get("eth0"),
    ).toEqual({ rxBytes: 1200, txBytes: 1900, rxRate: 100, txRate: 0 });
  });
});

describe("privileged helper seam", () => {
  const osfactsBody = (extraListener = false) =>
    [
      "V\t2",
      "P\t42\t1\tserver",
      "S\t42\t1700000000123456",
      "U\t42\tcwd\tEACCES",
      "U\t42\tports\tEACCES",
      "L\tunclaimed\t-\t1000\t8080\t0100007f",
      ...(extraListener ? ["L\tunclaimed\t-\t1000\t9090\t0100007f"] : []),
      "",
    ].join("\n");

  // A reading as the seam hands it back (the socket document adds "Z", which
  // the client strips before parsing).
  const helperReadingBody = (extraListener = false) =>
    [
      "V\t2",
      "S\t42\t1700000000123456",
      'CWD\t42\t"/srv/foreign"',
      "L\tclaimed\t42\t1000\t8080\t0100007f",
      ...(extraListener
        ? ["L\tclaimed\t42\t1000\t9090\t0100007f"]
        : []),
      "",
    ].join("\n");
  const helperDocument = (extraListener = false) =>
    `${helperReadingBody(extraListener)}Z\n`;

  it("reuses one helper answer for 10 s while the listener set is unchanged", async () => {
    let calls = 0;
    let clock = 1_000;
    let body = osfactsBody();
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(body)),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => clock,
      async () => new Map(),
      () => {
        calls++;
        return Effect.succeed(parseSnapshotOutput(helperReadingBody()));
      },
    );

    await reader.readProcesses();
    expect(calls).toBe(1);
    clock = 3_000;
    await reader.readProcesses();
    expect(calls).toBe(1);

    body = osfactsBody(true);
    clock = 5_000;
    await reader.readProcesses();
    expect(calls).toBe(2);
  });

  it("asks again after the 10 s window", async () => {
    let calls = 0;
    let clock = 1_000;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(osfactsBody())),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => clock,
      async () => new Map(),
      () => {
        calls++;
        return Effect.succeed(parseSnapshotOutput(helperReadingBody()));
      },
    );

    await reader.readProcesses();
    clock = 12_000;
    await reader.readProcesses();
    expect(calls).toBe(2);
  });

  it("stays silent when the helper is not installed", async () => {
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(osfactsBody())),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 1_000,
      async () => new Map(),
      () =>
        Effect.fail(
          new OsfactsSpawnError({
            message: "osfacts-privileged missing",
            cause: Object.assign(new Error("missing"), { code: "ENOENT" }),
          }),
        ),
    );

    const processes = await reader.readProcesses();
    const errors = [...(await reader.readSourceErrors()).values()];
    expect(errors).toEqual([]);
    expect(processes.get(42)).toMatchObject({
      cwd: null,
      listeners: [],
      unreadable: [
        { facet: "cwd", errno: "EACCES" },
        { facet: "ports", errno: "EACCES" },
      ],
    });
  });

  it("names the helper source for refused, timeout, version and parse failures", async () => {
    const failures = [
      {
        error: new OsfactsSpawnError({
          message: "refused",
          cause: Object.assign(new Error("refused"), {
            code: "ECONNREFUSED",
          }),
        }),
        code: "ECONNREFUSED",
      },
      {
        error: new OsfactsSpawnError({
          message: "denied",
          cause: Object.assign(new Error("denied"), { code: "EACCES" }),
        }),
        code: "EACCES",
      },
      {
        error: new OsfactsSpawnError({
          message: "no answer within 5000 ms",
          cause: new Error("no answer within 5000 ms"),
        }),
        code: "UNAVAILABLE",
      },
      { error: new OsfactsVersionError({ message: "V3" }), code: "VERSION" },
      { error: new OsfactsParseError({ message: "truncated" }), code: "PARSE" },
    ];

    for (const { error, code } of failures) {
      const reader = createOsfactsReader(
        "/nix/store/osfacts/bin/osfacts",
        "linux",
        "test",
        () => Effect.succeed(parseSnapshotOutput(osfactsBody())),
        () => Effect.succeed(parseHostOutput(hostFixture)),
        () => 1_000,
        async () => new Map(),
        () => Effect.fail(error),
      );
      const processes = await reader.readProcesses();
      const errors = [...(await reader.readSourceErrors()).values()];
      expect(errors).toEqual([
        {
          operation: "snapshot",
          source: "osfacts-privileged",
          facet: "cwd",
          code,
        },
        {
          operation: "snapshot",
          source: "osfacts-privileged",
          facet: "ports",
          code,
        },
      ]);
      expect(processes.get(42)?.cwd).toBeNull();
    }
  });

  it("reads a real helper socket and fills the foreign process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drishti-privileged-"));
    const path = join(dir, "snapshot.sock");
    const server = createServer((socket) => {
      socket.end(helperDocument());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    try {
      const reader = createOsfactsReader(
        "/nix/store/osfacts/bin/osfacts",
        "linux",
        "test",
        () => Effect.succeed(parseSnapshotOutput(osfactsBody())),
        () => Effect.succeed(parseHostOutput(hostFixture)),
        () => 1_000,
        async () => new Map(),
        () => privilegedSnapshot(path),
      );
      const processes = await reader.readProcesses();
      const unclaimed = await reader.readUnclaimedListeners();
      expect(processes.get(42)).toMatchObject({
        cwd: "/srv/foreign",
        listeners: [{ uid: 1000, port: 8080, address: "0100007f" }],
        fallbacks: [
          { facet: "cwd", command: "osfacts-privileged" },
          { facet: "ports", command: "osfacts-privileged" },
        ],
        unreadable: [],
      });
      expect(unclaimed.size).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("privileged helper failures and self-reported blindness", () => {
  const osfactsBody = [
    "V\t2",
    "P\t42\t1\tserver",
    "S\t42\t1700000000123456",
    "U\t42\tcwd\tEACCES",
    "U\t42\tports\tEACCES",
    "L\tunclaimed\t-\t1000\t8080\t0100007f",
    "",
  ].join("\n");

  it("shows a source error the helper reports about itself", async () => {
    const helperReading = parseSnapshotOutput(
      [
        "V\t2",
        "S\t42\t1700000000123456",
        'CWD\t42\t"/srv/foreign"',
        "E\tproc_self_fdinfo\tports\tEINVAL",
        "",
      ].join("\n"),
    );
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(osfactsBody)),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => 1_000,
      async () => new Map(),
      () => Effect.succeed(helperReading),
    );

    const processes = await reader.readProcesses();
    const errors = [...(await reader.readSourceErrors()).values()];
    expect(errors).toEqual([
      {
        operation: "snapshot",
        source: "osfacts-privileged",
        facet: "ports",
        code: "EINVAL",
      },
    ]);
    expect(processes.get(42)).toMatchObject({
      cwd: "/srv/foreign",
      listeners: [],
      unreadable: [{ facet: "ports", errno: "EACCES" }],
    });
  });

  it("remembers a helper failure for the window and reports it again", async () => {
    let calls = 0;
    let clock = 1_000;
    const reader = createOsfactsReader(
      "/nix/store/osfacts/bin/osfacts",
      "linux",
      "test",
      () => Effect.succeed(parseSnapshotOutput(osfactsBody)),
      () => Effect.succeed(parseHostOutput(hostFixture)),
      () => clock,
      async () => new Map(),
      () => {
        calls++;
        return Effect.fail(
          new OsfactsSpawnError({
            message: "denied",
            cause: Object.assign(new Error("denied"), { code: "EACCES" }),
          }),
        );
      },
    );

    const first = [...(await reader.readSourceErrors()).values()];
    expect(calls).toBe(1);
    expect(first).toHaveLength(2);

    clock = 3_000;
    const second = [...(await reader.readSourceErrors()).values()];
    expect(calls).toBe(1);
    expect(second).toEqual(first);

    clock = 12_000;
    await reader.readSourceErrors();
    expect(calls).toBe(2);
  });
});
