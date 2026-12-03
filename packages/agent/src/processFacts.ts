/** Small primitives shared by the osfacts process map and the privileged
 *  merge: the identity of a listening socket, and the display cap both
 *  producers apply to a process fact. One definition each, so recovered and
 *  osfacts-read values cannot disagree.
 */
import type { UnclaimedListenerId } from "drishti-common";

/** The identity of one listening socket across readings. Two sockets can share
 *  it (SO_REUSEPORT, two pids), so it names a socket, not an owner. */
export function listenerKey(
  uid: number | null | undefined,
  address: string,
  port: number,
): UnclaimedListenerId {
  return `${uid ?? "-"}:${address}:${port}`;
}

/** osfacts caps its own display strings; a recovered cwd must read the same. */
export const PROCESS_FACT_MAX = 200;

export function truncateFact(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
