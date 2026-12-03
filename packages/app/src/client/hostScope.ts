/**
 * One host's scope: the host and the view state that belongs to it, made in one
 * place so a host view cannot be drawn without its own state.
 *
 * The returned accessor must be read TRACKED — in a `<Show when={…}>`, a memo or
 * JSX. Under Solid 2 a read with tracking off inside a running computation (an
 * untracked read in a component body) returns the value from before the pass, so
 * the host view would see a stale scope or none at all.
 */
import type { ScopedByEntry, SurfaceMapClient } from "@kolu/surface-map/client";
import { scopedByEntry } from "@kolu/surface-map/client";
import type { SurfaceMap } from "@kolu/surface-map";
import type { Pid } from "drishti-common";
import { type Accessor, createSignal, type Setter } from "solid-js";
import { hostSurfaceMap } from "../common/hostMap";

/** The host map's client — the value `connectSurfaceMap(hostSurfaceMap, …)`
 *  returns, named once so this module can type the map without importing
 *  `./wire` (which dials a socket on import). */
export type HostMapClient = typeof hostSurfaceMap extends SurfaceMap<
  infer KS,
  infer ES,
  infer Failure,
  infer Conn,
  infer Sibs
>
  ? SurfaceMapClient<KS, ES, Failure, Conn, Sibs>
  : never;

/** One host's remembered view state, held together with the host it belongs to. */
export type HostScope = {
  readonly host: string;
  selectedPid: Accessor<Pid | null>;
  setSelectedPid: Setter<Pid | null>;
};

/**
 * Per-host scopes owned by the host map's `scopedByEntry`: a host's state is
 * built on its first activation, retained across a switch-away, and disposed
 * when the host leaves the fleet. Returns only the active scope — the map
 * handle stays private here.
 */
export function createHostScopes(
  map: HostMapClient,
  selectedHost: Accessor<string | null>,
): Accessor<HostScope | undefined> {
  const scopes: ScopedByEntry<string, HostScope> = scopedByEntry(
    map,
    selectedHost,
    (host) => {
      const [selectedPid, setSelectedPid] = createSignal<Pid | null>(null);
      return { host, selectedPid, setSelectedPid };
    },
  );
  return scopes.active;
}
