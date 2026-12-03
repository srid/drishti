/**
 * The host view draws ONE value: the host together with its remembered state.
 * These tests drive the selection the way `App.tsx` does — a tracked
 * `<Show when={shown()} keyed>` — and record what each drawn host view got.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup, render } from "@solidjs/testing-library";
import { Show, createSignal, flush, type Accessor } from "solid-js";
import { directDispatch } from "@kolu/surface/links/direct";
import { connectSurfaceMap } from "@kolu/surface-map/client";
import {
  type EntryConnectionState,
  type EntrySession,
  type MapRegistry,
  serveSurfaceMap,
} from "@kolu/surface-map/server";
import type { ConnectionInfo } from "drishti-common/browser";
import { type HostFailure, hostSurfaceMap } from "../common/hostMap";
import {
  createHostScopes,
  type HostMapClient,
  type HostScope,
} from "./hostScope";

const A = "a";
const B = "b";

type LinkKind = "connected" | "connecting" | "failed";

function stateFor(
  kind: LinkKind,
): EntryConnectionState<"copying", HostFailure> {
  switch (kind) {
    case "connected":
      return { kind: "connected", clockOffset: null };
    case "connecting":
      return { kind: "copying" };
    case "failed":
      return {
        kind: "failed",
        failure: { reason: "unreachable" },
        evidence: [],
      };
  }
}

/** A host map served in-process over a small membership registry. The members
 *  carry link states only — no test subscribes to a host's data, so each
 *  session's dispatch has no handlers behind it. */
function makeFixture(hosts: readonly string[], kind: LinkKind) {
  const sessions = new Map<
    string,
    EntrySession<"copying", HostFailure, ConnectionInfo>
  >();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const registry: MapRegistry<
    string,
    "copying",
    HostFailure,
    ConnectionInfo
  > = {
    members: () => [...sessions.keys()],
    has: (host) => sessions.has(host),
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    resolve: (host) => {
      const session = sessions.get(host);
      if (session === undefined) throw new Error(`unresolvable host ${host}`);
      return session;
    },
  };
  const add = (host: string) => {
    sessions.set(host, {
      kind: "session",
      dispatch: directDispatch({ handlers: {} }),
      state: stateFor(kind),
    });
    notify();
  };
  for (const host of hosts) add(host);

  const served = serveSurfaceMap(hostSurfaceMap, registry);
  const client: HostMapClient = connectSurfaceMap(
    hostSurfaceMap,
    directDispatch(served),
    {
      onClientError: (_policy, err) => {
        throw new Error(`unexpected client error: ${err.message}`);
      },
    },
  );
  return {
    client,
    add,
    remove(host: string) {
      sessions.delete(host);
      notify();
    },
    dispose() {
      client.dispose();
      served.dispose();
    },
  };
}

/** Let the direct dispatch's deferred calls and the membership publish settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  }
}

type Draw = {
  host: string;
  expected: string | null;
  scope: HostScope;
};

const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

function Probe(props: {
  scope: HostScope;
  draws: Draw[];
  expected: () => string | null;
}) {
  props.draws.push({
    host: props.scope.host,
    expected: props.expected(),
    scope: props.scope,
  });
  return <div>{props.scope.host}</div>;
}

/** The same draw `App.tsx` uses: the scope itself is the keyed `<Show>` value. */
function App(props: {
  client: HostMapClient;
  selected: Accessor<string | null>;
  draws: Draw[];
  expected: () => string | null;
}) {
  const shown = createHostScopes(props.client, props.selected);
  return (
    <Show when={shown()} keyed fallback={<div>fleet</div>}>
      {(scope) => (
        <Probe scope={scope} draws={props.draws} expected={props.expected} />
      )}
    </Show>
  );
}

async function setup(hosts: readonly string[], kind: LinkKind) {
  const fixture = makeFixture(hosts, kind);
  disposers.push(() => fixture.dispose());

  const [selected, setSelected] = createSignal<string | null>(null);
  const draws: Draw[] = [];
  let expected: string | null = null;

  render(() => (
    <App
      client={fixture.client}
      selected={selected}
      draws={draws}
      expected={() => expected}
    />
  ));
  await settle();

  const show = async (host: string | null) => {
    expected = host;
    setSelected(host);
    flush();
    await settle();
    if (host !== null) expect(draws.at(-1)?.host).toBe(host);
  };
  await show(A);
  return { fixture, draws, show };
}

/** Case 5 for every draw: the scope's host is the host that was selected. */
function expectEveryDrawOnItsHost(draws: Draw[]) {
  for (const draw of draws) expect(draw.expected).toBe(draw.host);
}

for (const kind of ["connected", "connecting", "failed"] as const) {
  describe(`a ${kind} host`, () => {
    it("keeps its state across the fleet page", async () => {
      const { draws, show } = await setup([A, B], kind);
      await show(A);
      draws.at(-1)!.scope.setSelectedPid(4242);
      flush();

      await show(null);
      await show(A);

      expect(draws.at(-1)!.host).toBe(A);
      expect(draws.at(-1)!.scope.selectedPid()).toBe(4242);
      expectEveryDrawOnItsHost(draws);
    });

    it("draws another host with its own state", async () => {
      const { draws, show } = await setup([A, B], kind);
      await show(A);
      draws.at(-1)!.scope.setSelectedPid(4242);
      flush();

      await show(null);
      await show(B);

      expect(draws.at(-1)!.host).toBe(B);
      expect(draws.at(-1)!.scope.selectedPid()).toBe(null);
      expectEveryDrawOnItsHost(draws);
    });

    it("restores the host it left when switching straight back", async () => {
      const { draws, show } = await setup([A, B], kind);
      await show(A);
      draws.at(-1)!.scope.setSelectedPid(4242);
      flush();

      await show(B);
      expect(draws.at(-1)!.host).toBe(B);
      expect(draws.at(-1)!.scope.selectedPid()).toBe(null);

      await show(A);
      expect(draws.at(-1)!.host).toBe(A);
      expect(draws.at(-1)!.scope.selectedPid()).toBe(4242);
      expectEveryDrawOnItsHost(draws);
    });

    it("falls back to the fleet when the drawn host leaves, and starts it fresh", async () => {
      const { fixture, draws, show } = await setup([A, B], kind);
      await show(A);
      draws.at(-1)!.scope.setSelectedPid(4242);
      flush();

      const before = draws.length;
      fixture.remove(A);
      await settle();
      expect(draws.length).toBe(before);

      fixture.add(A);
      await show(null);
      await show(A);

      expect(draws.at(-1)!.host).toBe(A);
      expect(draws.at(-1)!.scope.selectedPid()).toBe(null);
      expectEveryDrawOnItsHost(draws);
    });
  });
}
