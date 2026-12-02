import { describe, expect, it } from "bun:test";
import type { Process } from "drishti-common";
import {
  DEFAULT_PROCESS_SORT_KEY,
  fallbackTableMarker,
  processComparator,
  type ProcessLookup,
  processCellDetailText,
  processDetailMemoryText,
  processInspectionNotes,
  processMatches,
  processRowUptime,
  PROCESS_SORT_KEYS,
  processStateText,
  processTableRowPresentation,
  processTableCell,
  processThreadCell,
  unreadableCause,
  unreadableTableMarker,
  withheldTableMarker,
} from "./processPresentation";

/** The comparator takes a LOOKUP now (the process table reads a keyed store, not a
 *  materialised record), so these fixtures hand it one over a plain object. */
const look =
  (procs: Record<number, Process>): ProcessLookup =>
  (pid) =>
    procs[pid];

const process = (
  unreadable: Process["unreadable"],
  fallbacks: Process["fallbacks"] = [],
): Process => ({
  name: "server",
  command: "server --listen 8080",
  cpuPct: 0,
  user: "root",
  cwd: null,
  state: null,
  nice: null,
  threads: null,
  ppid: 1,
  rssBytes: null,
  startedAtMs: null,
  listeners: [],
  fallbacks,
  unreadable,
});

const fullyBlind = (): Process =>
  process([
    { facet: "proc", errno: "EPERM" },
    { facet: "ports", errno: "EPERM" },
    { facet: "mem", errno: "EPERM" },
    { facet: "start_time", errno: "EPERM" },
    { facet: "cpu_time", errno: "EPERM" },
    { facet: "uid", errno: "EPERM" },
    { facet: "cwd", errno: "EPERM" },
    { facet: "status", errno: "EPERM" },
    { facet: "argv", errno: "EPERM" },
  ]);

describe("process table qualified cells", () => {
  it("collapses a fully-blind row to one dimmed unreadable label", () => {
    const rendered = processTableRowPresentation(42, fullyBlind(), "—");

    expect(rendered.dimmed).toBe(true);
    expect(rendered.cells.command.text).toBe("unreadable · EPERM");
    expect(rendered.commandSecondary).toBeNull();
    expect(
      Object.values(rendered.cells).filter(({ text }) => text.includes("EPERM")),
    ).toHaveLength(1);
    expect(
      Object.entries(rendered.cells)
        .filter(([name]) => name !== "command")
        .every(([, cell]) => cell.kind === "plain" && cell.text === "—"),
    ).toBe(true);
  });

  it("keeps per-cell errno markers for a partially-blind row", () => {
    const rendered = processTableRowPresentation(
      42,
      process([{ facet: "ports", errno: "EIO" }]),
      "1m",
    );

    expect(rendered.dimmed).toBe(false);
    expect(rendered.cells.ports).toEqual({
      kind: "unreadable",
      text: "EIO",
    });
    expect(rendered.cells.command).toEqual({ kind: "plain", text: "server" });
  });

  it("renders a withheld ports errno in the PORTS cell instead of the empty dash", () => {
    expect(
      processTableCell(
        process([{ facet: "ports", errno: "EACCES" }]),
        "ports",
        "—",
      ),
    ).toEqual({ kind: "withheld", text: "EACCES" });
  });

  it("treats a foreign process's withheld cwd and ports as quiet, not faulty", () => {
    const foreign = {
      ...process([
        { facet: "cwd", errno: "EACCES" },
        { facet: "ports", errno: "EACCES" },
      ]),
      user: "1000",
      cpuPct: 12.5,
      rssBytes: 4_000_000,
      startedAtMs: 1_000,
    };
    const rendered = processTableRowPresentation(42, foreign, "4h 0m");

    expect(rendered.dimmed).toBe(false);
    for (const name of ["user", "cpu", "mem", "uptime", "command"] as const) {
      expect(rendered.cells[name].kind).toBe("plain");
    }
    expect(rendered.cells.ports).toEqual({ kind: "withheld", text: "EACCES" });
    expect(rendered.commandSecondary).toEqual({
      kind: "withheld",
      text: "EACCES",
    });
  });

  it("keeps the dash for a readable process with no listeners", () => {
    expect(processTableCell(process([]), "ports", "—")).toEqual({
      kind: "plain",
      text: "—",
    });
  });

  it("qualifies threads with either broad or thread-specific status blindness", () => {
    expect(
      processThreadCell(
        process([{ facet: "status", errno: "EACCES" }]),
        "8",
      ),
    ).toEqual({ kind: "withheld", text: "EACCES" });
    expect(
      processThreadCell(
        process([{ facet: "status_threads", errno: "ENOTSUP" }]),
        "—",
      ),
    ).toEqual({ kind: "unreadable", text: "ENOTSUP" });
  });

  it("classifies permission errnos as withheld and everything else as failed", () => {
    expect(unreadableCause("EACCES")).toBe("withheld");
    expect(unreadableCause("EPERM")).toBe("withheld");
    for (const errno of ["EIO", "ENOTSUP", "ENOENT"]) {
      expect(unreadableCause(errno)).toBe("failed");
      expect(
        processTableCell(process([{ facet: "cwd", errno }]), "cwd", "—"),
      ).toEqual({ kind: "unreadable", text: errno });
    }
  });

  it("reduces an errno to a subtle marker without losing hover or accessible text", () => {
    expect(unreadableTableMarker("EACCES")).toEqual({
      glyph: "⊘",
      title: "EACCES",
      ariaLabel: "Unreadable: EACCES",
    });
  });

  it("words a withheld fact as an OS disclosure rule, not a failure", () => {
    expect(withheldTableMarker("EACCES")).toEqual({
      glyph: "⊘",
      title:
        "Not disclosed by the OS to this user (EACCES). The process owner or root can read it.",
      ariaLabel:
        "Not disclosed by the OS to this user (EACCES): the process owner or root can read it.",
    });
  });

  it("quietly identifies a command fallback without replacing its recovered value", () => {
    const recovered = process([], [
      { facet: "cpu_time", command: "/bin/ps" },
    ]);

    expect(processTableCell(recovered, "cpu_time", "17.5%")).toEqual({
      kind: "fallback",
      text: "17.5%",
      command: "/bin/ps",
    });
    expect(fallbackTableMarker("/bin/ps")).toEqual({
      glyph: "↩",
      title: "Command fallback: /bin/ps",
      ariaLabel: "Value recovered using command fallback: /bin/ps",
    });
  });
});

describe("process detail presentation", () => {
  it("renders resident memory as bytes and a percentage of host memory", () => {
    expect(processDetailMemoryText(4_000_000_000, 16_000_000_000)).toBe(
      "4.0 GB · 25.0%",
    );
  });

  it("reprojects a remote process start through the host clock lens", () => {
    expect(
      processRowUptime(3_605_000, 7_200_000, (remoteMs) => remoteMs - 5_000),
    ).toBe("1h 0m");
  });

  it("restores human process-state labels", () => {
    expect(processStateText("R")).toBe("running (R)");
    expect(processStateText(null)).toBe("—");
  });

  it("lists withheld, blind and recovered facets together and never claims full native", () => {
    expect(processInspectionNotes(process([]))).toEqual([]);
    expect(
      processInspectionNotes(
        process(
          [{ facet: "cwd", errno: "EPERM" }],
          [{ facet: "cpu_time", command: "/bin/ps" }],
        ),
      ),
    ).toEqual([
      { text: "cwd withheld by OS (EPERM)", tone: "quiet" },
      { text: "cpu_time via /bin/ps", tone: "quiet" },
    ]);
    expect(
      processInspectionNotes(process([{ facet: "ports", errno: "EACCES" }])),
    ).toEqual([{ text: "ports withheld by OS (EACCES)", tone: "quiet" }]);
    expect(
      processInspectionNotes(process([{ facet: "ports", errno: "EIO" }])),
    ).toEqual([{ text: "ports blind (EIO)", tone: "warn" }]);
  });

  it("words a withheld detail fact instead of showing a bare errno", () => {
    expect(processCellDetailText({ kind: "withheld", text: "EACCES" })).toBe(
      "not disclosed (EACCES)",
    );
    expect(processCellDetailText({ kind: "plain", text: "/srv" })).toBe("/srv");
    expect(processCellDetailText({ kind: "unreadable", text: "EIO" })).toBe(
      "EIO",
    );
  });
});

describe("restored process sorting and search", () => {
  it("accepts legacy cpu/user preferences and defaults to CPU", () => {
    expect(PROCESS_SORT_KEYS).toContain("cpu");
    expect(PROCESS_SORT_KEYS).toContain("user");
    expect(PROCESS_SORT_KEYS).not.toContain("ports");
    expect(DEFAULT_PROCESS_SORT_KEY).toBe("cpu");
  });

  it("sorts CPU descending and user ascending", () => {
    const procs = {
      1: { ...process([]), cpuPct: 2, user: "root" },
      2: { ...process([]), cpuPct: 40, user: "1000" },
    };
    expect([1, 2].sort(processComparator("cpu", look(procs)))).toEqual([2, 1]);
    expect([1, 2].sort(processComparator("user", look(procs)))).toEqual([2, 1]);
  });

  it("sorts fully-blind rows below readable zero-CPU rows", () => {
    const procs = {
      1: fullyBlind(),
      2: process([]),
    };

    expect([1, 2].sort(processComparator("cpu", look(procs)))).toEqual([2, 1]);
  });

  it("searches uid presentation, cwd, and full argv", () => {
    const restored = {
      ...process([]),
      user: "1000",
      cwd: "/srv/drishti",
      command: "/usr/bin/bun --inspect=9229",
    };
    expect(processMatches(42, restored, "1000")).toBe(true);
    expect(processMatches(42, restored, "drishti")).toBe(true);
    expect(processMatches(42, restored, "inspect=9229")).toBe(true);
  });

  it("finds fully-blind rows by errno", () => {
    expect(processMatches(42, fullyBlind(), "eperm")).toBe(true);
  });
});
