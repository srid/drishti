/**
 * The host view draws ONE value: the host together with its remembered state.
 * These tests drive the selection the way `App.tsx` does — a tracked
 * `<Show when={shown()} keyed>` — and record what each drawn host view got.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { cleanup, render } from "@solidjs/testing-library";
import { Show, createEffect, createSignal, flush, type Accessor } from "solid-js";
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
import { createHostScopes, type HostScope } from "./hostScope";
import type { HostMapClient } from "./wire";

const A = "a";
const B = "b";

type LinkKind = "connected" | "connecting" | "failed";

/** The client's observed entry state for each fixture link state. */
const STATE_KIND: Record<LinkKind, string> = {
  connected: "connected",
  connecting: "warming",
  failed: "failed",
};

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
  /** The host selected when this draw ran. */
  selectedAtDraw: string | null;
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
  selectedAt: () => string | null;
}) {
  props.draws.push({
    host: props.scope.host,
    selectedAtDraw: props.selectedAt(),
    scope: props.scope,
  });
  return <div>{props.scope.host}</div>;
}

/** The same draw `App.tsx` uses: the scope itself is the keyed `<Show>` value. */
function App(props: {
  client: HostMapClient;
  selected: Accessor<string | null>;
  selectedAt: () => string | null;
  draws: Draw[];
  assessedKinds: string[];
}) {
  const shown = createHostScopes(props.client, props.selected);
  // A tracked read of the member's state, so the fixture proves the link state
  // under test really reaches the client (not just the server registry).
  createEffect(
    () => props.client.entry(A).state().kind,
    (kind) => {
      props.assessedKinds.push(kind);
    },
  );
  return (
    <Show when={shown()} keyed fallback={<div>fleet</div>}>
      {(scope) => (
        <Probe scope={scope} draws={props.draws} selectedAt={props.selectedAt} />
      )}
    </Show>
  );
}

async function setup(hosts: readonly string[], kind: LinkKind) {
  const fixture = makeFixture(hosts, kind);
  disposers.push(() => fixture.dispose());

  const [selected, setSelected] = createSignal<string | null>(null);
  const draws: Draw[] = [];
  const assessedKinds: string[] = [];
  let selectedAt: string | null = null;

  render(() => (
    <App
      client={fixture.client}
      selected={selected}
      selectedAt={() => selectedAt}
      draws={draws}
      assessedKinds={assessedKinds}
    />
  ));
  await settle();
  expect(assessedKinds.at(-1)).toBe(STATE_KIND[kind]);

  /** Select `host` (null = fleet) and assert what the screen shows afterwards.
   *  A change of screen must add exactly one draw; an unchanged one adds none. */
  const show = async (host: string | null) => {
    const beforeText = document.body.textContent;
    const beforeDraws = draws.length;
    selectedAt = host;
    setSelected(host);
    flush();
    await settle();
    if (host === null) {
      expect(document.body.textContent).toBe("fleet");
      expect(draws.length).toBe(beforeDraws);
      return;
    }
    expect(document.body.textContent).toBe(host);
    expect(draws.length).toBe(
      beforeText === host ? beforeDraws : beforeDraws + 1,
    );
    expect(draws.at(-1)!.host).toBe(host);
  };
  await show(A);
  return { fixture, draws, show };
}

/** Every draw was made while its own host was the selected one. */
function expectEveryDrawOnItsHost(draws: Draw[]) {
  for (const draw of draws) expect(draw.selectedAtDraw).toBe(draw.host);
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
      expect(document.body.textContent).toBe("fleet");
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
