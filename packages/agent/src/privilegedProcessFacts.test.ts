import { describe, expect, it } from "bun:test";
import type { Process, UnclaimedListener } from "drishti-common";
import { parseSnapshotOutput } from "osfacts-client";
import { listenerKey } from "./processFacts";
import {
  mergePrivilegedProcessFacts,
  PRIVILEGED_COMMAND,
} from "./privilegedProcessFacts";

const process = (overrides: Partial<Process> = {}): Process => ({
  name: "server",
  command: "server",
  cpuPct: 0,
  user: "1000",
  cwd: "/own",
  state: "S",
  nice: 0,
  threads: null,
  ppid: 1,
  rssBytes: null,
  startedAtMs: 1000,
  listeners: [],
  fallbacks: [],
  unreadable: [],
  ...overrides,
});

const foreign = (overrides: Partial<Process> = {}): Process =>
  process({
    cwd: null,
    unreadable: [
      { facet: "cwd", errno: "EACCES" },
      { facet: "ports", errno: "EACCES" },
    ],
    ...overrides,
  });

const socket = {
  uid: 1000,
  port: 8080,
  address: "0100007f",
};
const socketKey = listenerKey(socket.uid, socket.address, socket.port);

const unclaimed = (): Map<string, UnclaimedListener> =>
  new Map([[socketKey, socket]]);

const reading = (body: string) => parseSnapshotOutput(`V\t2\n${body}`);

describe("privileged process facts merge", () => {
  it("fills only the unreadable cwd and ports, with provenance", () => {
    const original = foreign();
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          'CWD\t42\t"/srv/foreign"',
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toEqual({
      ...original,
      cwd: "/srv/foreign",
      listeners: [socket],
      fallbacks: [
        { facet: "cwd", command: PRIVILEGED_COMMAND },
        { facet: "ports", command: PRIVILEGED_COMMAND },
      ],
      unreadable: [],
    });
    expect(merged.unclaimedListeners.size).toBe(0);
    expect(original.cwd).toBeNull();
    expect(original.listeners).toEqual([]);
  });

  it("leaves a process whose start time does not match", () => {
    const original = foreign();
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t999000",
          'CWD\t42\t"/srv/old"',
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toBe(original);
    expect([...merged.unclaimedListeners.entries()]).toEqual([
      ...unclaimed().entries(),
    ]);
  });

  it("never replaces a cwd osfacts read itself", () => {
    const original = process({
      unreadable: [{ facet: "ports", errno: "EACCES" }],
    });
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          'CWD\t42\t"/srv/other"',
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    ).processes.get(42)!;

    expect(merged.cwd).toBe("/own");
    expect(merged.fallbacks).toEqual([
      { facet: "ports", command: PRIVILEGED_COMMAND },
    ]);
    expect(merged.listeners).toEqual([socket]);
  });

  it("keeps an unclaimed listener when two sockets share its key", () => {
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, foreign()]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          `L\tunclaimed\t-\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)?.listeners).toEqual([socket]);
    expect(merged.unclaimedListeners.get(socketKey)).toEqual(socket);
  });

  it("drops a claim for a listener the current reading no longer lists", () => {
    const original = foreign();
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      new Map(),
      reading(
        [
          "S\t42\t1000000",
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    // The claim itself is dropped, but the helper READ this process's ports:
    // zero listeners is an answer, so the withheld marker goes and the
    // provenance stays.
    expect(merged.processes.get(42)).toEqual({
      ...original,
      listeners: [],
      fallbacks: [{ facet: "ports", command: PRIVILEGED_COMMAND }],
      unreadable: [{ facet: "cwd", errno: "EACCES" }],
    });
    expect(merged.unclaimedListeners.size).toBe(0);
  });

  it("answers ports with zero listeners for another read process", () => {
    const withListener = foreign({ startedAtMs: 1000 });
    const without = foreign({ startedAtMs: 2000 });
    const merged = mergePrivilegedProcessFacts(
      new Map([
        [42, withListener],
        [43, without],
      ]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          "S\t43\t2000000",
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(43)).toMatchObject({
      listeners: [],
      fallbacks: [{ facet: "ports", command: PRIVILEGED_COMMAND }],
      unreadable: [{ facet: "cwd", errno: "EACCES" }],
    });
    expect(merged.processes.get(42)?.listeners).toEqual([socket]);
  });

  it("gives nothing to a process whose ports osfacts read itself", () => {
    const original = process({ unreadable: [] });
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toBe(original);
  });

  it("does not treat a blind helper ports source as an answer", () => {
    const original = foreign();
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          "E\tproc_self_fdinfo\tports\tEINVAL",
          `L\tclaimed\t42\t${socket.uid}\t${socket.port}\t${socket.address}`,
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toBe(original);
  });

  it("leaves the process alone when the helper was blind on that facet", () => {
    const original = foreign();
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          "U\t42\tcwd\tEACCES",
          "U\t42\tports\tEACCES",
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toBe(original);
  });

  it("does not apply a helper row to a process with no start identity", () => {
    const original = foreign({ startedAtMs: null });
    const merged = mergePrivilegedProcessFacts(
      new Map([[42, original]]),
      unclaimed(),
      reading(
        [
          "S\t42\t1000000",
          'CWD\t42\t"/srv/foreign"',
          "",
        ].join("\n"),
      ),
    );

    expect(merged.processes.get(42)).toBe(original);
  });
});
