/**
 * The state directory drishti's local agent uses as its daemon home.
 *
 * `@kolu/surface-daemon`'s `"state"` placement is `$HOME/.local/state/<app>`
 * and deliberately ignores `$XDG_STATE_HOME` (a daemon's rendezvous must not
 * move with the launch context). `daemonHome` creates that directory `0700` and
 * REFUSES to serve from one that is not a real directory, owned by this user,
 * with no group/other bits — and it never repairs an existing directory.
 *
 * drishti's parent server shares this directory: with no `$XDG_STATE_HOME` and
 * no `DRISHTI_HOSTS_FILE` override, `hosts.json` is written into it. So the
 * parent server is usually the first process to create it, and it used to
 * create it with `mkdir`'s default mode — `0755` under the usual umask. That
 * one lax creation is permanent: every later localhost agent boot then died
 * with
 *
 *     daemonHome: … is not a private owner-only directory
 *     (must be owned by the current user with mode 0700)
 *
 * which the UI showed as "boot refused" for the machine drishti runs on.
 *
 * Creation is fixed where it happens (`hostsStore.saveHosts`); this module is
 * the one-time repair for directories earlier servers left lax. It decides
 * only the question the framework cannot answer for a directory it did not
 * create — may this process tighten it? — and leaves the acceptance judgment to
 * `daemonHome`, so a kolu release that changes the contract changes the verdict
 * here too.
 */

import { chmod, lstat, mkdir } from "node:fs/promises";
import { daemonHome, resolveDaemonHome } from "@kolu/surface-daemon";
import { makeLogger } from "./log";

const log = makeLogger("statedir");

/**
 * Create the daemon home `0700`, or tighten an existing lax one this user owns.
 *
 * Filesystem failures are logged, never thrown: the parent server keeps serving
 * the other hosts, and the local agent's own refusal is the actionable evidence
 * for anything this cannot fix.
 */
export async function ensureStateDir(): Promise<void> {
  const opts = { app: "drishti", placement: "state" } as const;
  const dir = resolveDaemonHome(opts).dir;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    const uid = process.getuid?.();
    const ours = uid === undefined || st.uid === uid;
    if (st.isDirectory() && ours && (st.mode & 0o777) !== 0o700) {
      // The mode an older parent server created it with. Owner-only is the
      // agent's contract; the directory holds nothing but drishti's own state.
      await chmod(dir, 0o700);
      log(`tightened ${dir} to 0700 (it was ${(st.mode & 0o777).toString(8)})`);
    }
    // The judge, not a copy of its rule: refuses a symlink, a foreign owner, or
    // any mode the framework stops accepting.
    daemonHome(opts);
  } catch (err) {
    log(
      `${dir} is not usable as the agent's daemon home: ${(err as Error).message}`,
    );
  }
}
