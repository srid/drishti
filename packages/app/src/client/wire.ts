/**
 * Client-side surface bundle — ONE WebSocket for the whole app.
 *
 * Every configured host used to get its own `PartySocket` via
 * `connectSurface`; that's DELETED (`@kolu/surface-map` adoption). Now the
 * admin socket — drishti's control plane (host set + the surface-app
 * sibling) — is the ONLY connection. Every host's own data (`system` /
 * `cpuCores` / `processes` / `connection` / …) rides the SAME
 * transport, key-folded through the `hosts` host MAP
 * (`../common/hostMap.ts`): `connectSurfaceMap(hostSurfaceMap,
 * conn.transport, "hosts")` slices the map's link off the admin socket's
 * BRANDED handle, so every host chip's dot floors on the SAME real
 * transport liveness the control plane already watches — there is no
 * second socket, no second half-open watchdog, and no per-host
 * `disposeHostSurface` left to call on removal (a departed host's live
 * subs end typed, over this one socket, the instant the server's `entries`
 * drops the key).
 *
 * `connectSurfaces` wires the half-open liveness heartbeat — probing the
 * framework-reserved `system.live` round-trip — BY CONSTRUCTION, and its
 * BRANDED transport handle is what `connectSurfaceMap` requires (never a
 * raw link), so a silently half-open connection can no longer paint a
 * green host-map dot either.
 *
 * TOP-LEVEL AWAIT: `connectSurfaces` is async under Effect — the dial is an
 * effect, and building the protocol's fibers cannot be run synchronously.
 * Awaiting it HERE, once, keeps every consumer's import synchronous-looking:
 * an importer of this module simply evaluates after the wire exists, rather
 * than each of the ~40 call sites learning that `hostMap` might not be there
 * yet. It does NOT block on the socket opening — the link constructs the
 * socket and retries on its own fiber — so this is a microtask, not a network
 * wait.
 */

import { Effect } from "effect";
import type { WatchableWire } from "@kolu/surface/link";
import { createNotify } from "@kolu/surface-app/notify";
import { connectSurfaces } from "@kolu/surface-app/solid";
import { connectSurfaceMap } from "@kolu/surface-map/client";
import { createRoot } from "solid-js";
import type { ClientErrorPolicy } from "drishti-common/browser";
import { adminSurfaces } from "../common/admin-surface";
import { ADMIN_HOST_SENTINEL } from "../common/host";
import { hostSurfaceMap } from "../common/hostMap";

// There is no `pid` echo to declare or feed here any more. `connectSurfaces`
// owns the whole stale-tab handshake now: it probes the framework-reserved
// `system/identity` member on every wire OPEN and threads the parent's
// `processId` back as the `pid` query param on the next (re)dial, so the parent
// recognizes a stale tab after a restart and rejects it at the handshake. drishti
// used to declare the echo here and feed it from `<SurfaceAppProvider onProcessId>`
// — an app-side step which, omitted, leaves the parent's gate unable to reject
// anything at all (juspay/kolu#2133).

// The ONE WS URL — WITHOUT the `pid` (the echo appends it). `host=` is kept
// as the routing sentinel `main.ts`'s upgrade handler still checks, though
// there is now exactly one thing it can route to.
function wsBase(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/rpc/ws?host=${encodeURIComponent(ADMIN_HOST_SENTINEL)}`;
}

// The socket's connect deadline and backoff are NO LONGER the app's to tune.
//
// partysocket's `connectionTimeout` existed because its 4s default made the
// socket flap while the parent provisioned the FIRST host's agent via
// `nix copy` (30s+). Under Effect the link owns its own retry SCHEDULE and
// never times a connect ATTEMPT out at all: a dial that is still in progress
// stays in progress, and a dial that fails is retried on an exponential
// backoff (500ms ×1.5, capped at 5s) until the wire opens or the server
// retires it. There is nothing left to flap — the deadline existed to stop a
// premature abandon, and the premature abandon is gone. What DOES still bound
// the parent's own connect handshake is `CONNECT_TIMEOUT_MS` in
// `server/hostRegistry.ts`, which is the budget that was always doing the real
// work here.

// The admin transport multiplexes TWO sibling surfaces (kolu#1197/#1201):
// drishti's own `admin` surface (host-lifecycle procedures) and
// surface-app's complete surface (the `buildInfo` cell).
// `connectSurfaces` splits the one link into a per-key client bundle and
// folds them into ONE `health()` fact (`live` AND-reduced across siblings
// off the one socket). It ALWAYS wires the half-open watchdog (it mints the
// watchdog-backed `LiveSignal` every client — and now the host map too —
// requires). The `<SurfaceAppProvider>` lifecycle over the SAME socket
// (`App.tsx`) opts ITS own watchdog out (`heartbeat={false}`) so the socket
// isn't double-watched; the lifecycle still retires the socket on a
// stale-restart. The `retired` handler below is this seam's own required
// answer to the terminal state.
/** The ONE drishti client-error interpreter (SR11, fork-A) — the single place drishti's
 *  app-owned {@link ClientErrorPolicy} arm is rendered. drishti has no Toaster, so it
 *  LOGS: `console.error(label, err)` where `label` is the member's declared message. It
 *  REPLACES the hand-rolled `onHostMembershipError` (folded into the `entries` membership
 *  collection's declared policy) and every per-use-site `onError`. Registered at BOTH
 *  seams (`connectSurfaces` for the root admin/surfaceApp siblings — origin-free; and
 *  `connectSurfaceMap` for the host map — the membership + per-host entry members), so a
 *  spec-declared `client.onError` reaches app code without any use-site `onError`.
 *
 *  The single `{ kind: "log" }` arm makes the body total — nothing else is spellable —
 *  the log twin of kolu's toast/hostToast/scopedSub `match(...).exhaustive()`. */
export function interpretClientError(p: ClientErrorPolicy, err: Error): void {
  console.error(p.label, err);
}

const conn = await connectSurfaces({
  surfaces: adminSurfaces,
  url: wsBase,
  // The host map's tags ride THIS wire but are not reached through
  // `clients.<key>` — they are dialled over `conn.transport` below. Effect
  // RPC's flat client resolves a call's payload/success SCHEMAS by looking its
  // tag up in the group the wire was built over, so a tag the group never
  // minted cannot be dispatched at all: without this the socket would connect
  // and then every `surface/hosts/*` call would die. This is the client twin
  // of `admin-router.ts`'s served-group merge, assembled from the same source.
  extraGroups: [hostSurfaceMap.group],
  // The root admin/surfaceApp siblings carry NO policy today (`TPolicy = never`), so this
  // never fires for them — but registering the ONE interpreter at BOTH seams keeps the
  // seam symmetric with `connectSurfaceMap` below (and honest the day a root member ever
  // declares a policy). See design §A: the app spells ONE interpreter.
  onClientError: (p, e) => interpretClientError(p as ClientErrorPolicy, e),
  // REQUIRED, and deliberately so — this is the one state a wire never recovers
  // from: the parent retired this tab, the link has stopped dialling for good, and
  // every call on it now fails. The user-facing recovery already rides the same
  // wire (`<SurfaceAppProvider>`'s lifecycle reads the terminal status as a
  // definitive `restarted`, and `<TransportOverlay>` offers the Reload), so what
  // this adds is the RECORD, in drishti's idiom — it has no Toaster; it logs.
  retired: () =>
    console.error(
      "the parent retired this tab — it was bound to a process that no longer exists; reload to recover",
    ),
});

/** The watchable wire under every client here — status observability plus the
 *  imperative `forceReconnect()`. Handed to `<SurfaceAppProvider>`'s
 *  `createServerLifecycle`, which derives connecting/connected/restarted from
 *  its status stream. The raw socket is no longer reachable: the link owns the
 *  dial, the retry schedule, and the terminal-close classifier. */
export const wire: WatchableWire = conn.link.wire;

// ── The host MAP — a keyed map of remote surfaces: ONE entry surface
//    (`browserSurface`) served N times, keyed by host. `host` is no longer a
//    dedicated socket — every host's `system`/`cpuCores`/`processesSnapshot`/
//    `connection` rides `hostMap.entry(host)` (a pure point lens) or
//    `hostMap.useEntry(activeHost)` (a reactive lens that re-keys on
//    switch). The map is dialled over the `hosts` SIBLING of `conn`'s
//    BRANDED transport handle: `connectSurfaceMap` slices the sibling named
//    by the map itself (`hostSurfaceMap.name === "hosts"`, PR3 — no separate
//    siblingKey arg) and recovers the parent `connectSurfaces` watchdog `live` by
//    construction (the handle is unforgeable), so every chip floors on the
//    real socket — there is no raw `{ live }` seam to pass a
//    green-over-dead accessor through.
//
// Dialled inside an app-lifetime `createRoot`: `connectSurfaceMap` captures
// `getOwner()` as the client-lifetime owner for its per-key client caches AND
// creates the departed-membership prune effect under it. At module scope there
// is no owner, so that effect would be created unowned (Solid 2's
// NO_OWNER_EFFECT: "effects created outside a reactive context will never be
// disposed"). This root is never disposed — the map lives as long as the tab —
// which is exactly what the owner expresses.
export const hostMap = createRoot(() =>
  connectSurfaceMap(hostSurfaceMap, conn.transport, {
    // SR11 — the host map's membership `entries` collection AND every per-host entry
    // member (system / alerts / cpuCores / networkInterfaces) declare
    // `{ kind: "log", label }` policies; route them all through the ONE
    // `interpretClientError`. The membership collection fires ORIGIN-FREE; a per-key
    // member would carry `{ key }`, which drishti's log arm ignores (it renders the
    // label + err, host-agnostic).
    onClientError: (p, e) => interpretClientError(p as ClientErrorPolicy, e),
  }),
);

/** The host map's client type — what `connectSurfaceMap(hostSurfaceMap, …)`
 *  returns. Named where the value lives, so consumers take it type-only. */
export type HostMapClient = typeof hostMap;

// The origin's ONE notification seam (kolu W5, `@kolu/surface-app/notify`) —
// the last hop of cross-host attention. App-scoped alongside the host map it
// draws from: `App.tsx`'s `watchByEntry` over `hostMap` fires `notify.show`
// per newly-raised alert, and `notify.onClick` routes a click's `{ host, id }`
// back to drill into that host. The payload shape `D` is drishti's own routing
// key — the framework carries it opaquely and hands it back verbatim.
export const notify = createNotify<{ host: string; id: string }>((data) => {
  // Validate the click envelope the framework relays (a live postMessage or a
  // cold-start URL param) before routing — a stale/pre-upgrade notification, or a
  // `{}` a degraded worker substitutes, is dropped rather than routed to
  // `expandHost(undefined)`. Both fields are plain strings here (a host key and a
  // metric-series id), so a shape check is the whole validation.
  if (typeof data !== "object" || data === null) return undefined;
  const d = data as Record<string, unknown>;
  if (typeof d.host !== "string" || typeof d.id !== "string") return undefined;
  return { host: d.host, id: d.id };
});

/** The per-host PROCEDURE client — `hostRpc(host).process.kill(...)` resolves at
 *  the map's key-folded wire path. The entry's bound `procedures` face, typed
 *  straight from `browserSurface`'s declaration — NO cast (the narrow `procedures`
 *  map dodges the TS2590 that the raw `entry.rpc` contract client trips on a generic
 *  map). Replaces the old `surfaceForHost(host).rpc`. */
export function hostRpc(host: string) {
  return hostMap.entry(host).procedures;
}

/** The per-host STREAM face — for the deliberately UN-ENROLLED stream reaches
 *  (`hostStreams(host).<key>.unenrolled`, fed to `unenrolledStreamCall`): the
 *  `metricHistory` mirror stream App consumes imperatively (the whole-process-set
 *  protocol is the `processes` collection's `deltas` verb now, not a stream, SR5).
 *  Typed from the declaration, no cast — the streams' dual of `hostRpc`'s
 *  procedures face. */
export function hostStreams(host: string) {
  return hostMap.entry(host).streams;
}

/** The per-host COLLECTION face — for the deliberately UN-ENROLLED deltas reach
 *  (`hostCollections(host).processes.unenrolledDeltas`, fed to `unenrolledStreamCall`):
 *  the process table watches the whole set OUTSIDE any per-host health fact (there is
 *  none — every host's data rides the ONE admin transport), so a dead feed surfaces
 *  via its own subscription's `error()`, not a gate flicker (kolu #1591, the deltas
 *  form, SR5). Typed from the declaration, no cast. */
export function hostCollections(host: string) {
  return hostMap.entry(host).collections;
}

/** Get the admin surface client — drishti's OWN `admin` surface, used for
 *  its host-lifecycle procedures. */
export function adminClient() {
  return conn.clients.admin;
}

/**
 * THE client's ONE run edge for a unary member call.
 *
 * A unary verb returns an `Effect` now, and an `Effect` is a DESCRIPTION: it
 * dispatches nothing until something runs it. `await`ing one compiles and
 * silently does nothing — the shape that bit kolu nine times — so every call
 * site in this client goes through this single named helper instead of
 * reaching for `Effect.runPromise` itself. Solid's event handlers, `createEffect`
 * bodies and store writers are synchronous callbacks with no Effect slot to
 * compose into; this is where that seam is, named once so it stays countable.
 */
export function runCall<A, E>(call: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(call);
}

/** The admin surface's bound PROCEDURES. `adminRpc().hosts.add(...)` /
 *  `.remove(...)` / `.reconnect(...)` / `.recheck(...)` resolve at
 *  `/surface/admin/hosts/<verb>` — typed from the declaration, no cast. */
export function adminRpc() {
  return conn.clients.admin.procedures;
}

/** The surface-app client over the admin transport — the global
 *  build-identity `buildInfo` cell, and (through its tag-scoped face) the
 *  FRAMEWORK-RESERVED `system/identity` restart probe. Handed to
 *  `<SurfaceAppProvider controlPlane=...>` and `probeSurfaceIdentity(...)`. The
 *  `surfaceApp` key is consumed by the scope, so the probe's wire path is
 *  `/surface/surfaceApp/system/identity` (the key does NOT reappear). */
export function surfaceAppClient() {
  return conn.clients.surfaceApp;
}

/** The ONE transport. drishti's control plane — surface-app's
 *  `<SurfaceAppProvider>` observes ITS status stream to derive the connection
 *  lifecycle (paired with the `surfaceApp.info` probe to tell a transient
 *  drop from a parent restart). Every host chip's dot ultimately floors on
 *  this same wire via `hostMap`'s branded transport slice. */
export function adminSocket(): WatchableWire {
  return wire;
}
