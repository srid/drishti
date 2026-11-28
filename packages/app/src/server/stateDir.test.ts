import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureStateDir } from "./stateDir";

const prevHome = process.env.HOME;
const temps: string[] = [];

/** A throwaway $HOME — the agent's daemon home is resolved from it. */
function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "drishti-statedir-"));
  temps.push(home);
  process.env.HOME = home;
  return home;
}

function daemonHomeIn(home: string): string {
  return join(home, ".local", "state", "drishti");
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensureStateDir", () => {
  it("creates the daemon home 0700 on a fresh install", async () => {
    const home = scratchHome();
    await ensureStateDir();
    expect(modeOf(daemonHomeIn(home))).toBe(0o700);
  });

  it("tightens the 0755 home an older parent server left behind", async () => {
    // The production incident: saveHosts' mkdir took the umask default, so the
    // first parent-server boot planted 0755 and daemonHome refused every local
    // agent boot from then on.
    const home = scratchHome();
    const dir = daemonHomeIn(home);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);

    await ensureStateDir();

    expect(modeOf(dir)).toBe(0o700);
  });

  it("reports a symlinked home instead of chmod'ing through it", async () => {
    const home = scratchHome();
    const target = join(home, "elsewhere");
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    const dir = daemonHomeIn(home);
    mkdirSync(join(home, ".local", "state"), { recursive: true });
    symlinkSync(target, dir);

    await ensureStateDir();

    // Untouched: a symlink is exactly what daemonHome's lstat refuses, and
    // following it to tighten the target would be the wrong directory.
    expect(modeOf(target)).not.toBe(0o700);
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  });
});
