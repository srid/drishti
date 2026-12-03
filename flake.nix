# IMPORTANT: zero flake inputs *except* `bun2nix` — anywhen convention.
# nixpkgs and kolu (for @kolu/surface, @kolu/surface-remote, @kolu/surface-map) are pinned
# via npins (see npins/sources.json), bypassing the flake input system to
# keep `nix develop` cold-eval fast (~1.0s vs ~7s per input). DO NOT add
# further flake inputs.
#
# `bun2nix` is the documented exception: there is no fetchBunDeps /
# buildBunPackage in nixpkgs, and bun2nix's nix layer is flake-parts-
# shaped — it cannot be cleanly imported from a non-flake-parts context.
# juspay/bun2nix's `rawflake` branch exposes `lib.mkBun2nix { pkgs }` so
# we feed it OUR npins-pinned pkgs (no transitive nixpkgs eval in our
# flake). The input is only realized when the `packages.*` attrset is
# evaluated — `nix develop` cold eval stays unchanged.
{
  inputs.bun2nix.url = "github:juspay/bun2nix/rawflake";

  # Pull prebuilt closures from kolu's binary cache (an odu bucket, the one
  # juspay/kolu's own flake declares). CI (see .github/workflows/nix-cache.yml)
  # pushes each build here, warming both CI and local `nix build`s — and the
  # push step finds the cache through THIS line (`odu cache target`).
  nixConfig = {
    extra-substituters = "https://cache.kolu.dev/kolu-r2";
    extra-trusted-public-keys = "kolu-r2-1:7KmFrK05rVrnxkyZi9hJGnJJmRCpg87u6MUQIk7nokQ=";
  };

  outputs = { self, bun2nix, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      perSystem = system:
        let
          pkgs = import ./nix/nixpkgs.nix { inherit system; };
          b2n = bun2nix.lib.mkBun2nix { inherit pkgs; };
        in
        { inherit pkgs b2n; };
      perSystemAttrs = builtins.listToAttrs (map
        (system: { name = system; value = perSystem system; })
        systems);
      eachSystem = f: builtins.mapAttrs (_: ctx: f ctx) perSystemAttrs;

      # surface-app's build-commit Nix helper — the upstream single source for
      # the env-var name and the `self.rev → short → "dev"` resolution. We
      # compose it instead of re-deriving the rev logic downstream.
      stamp = import ((import ./npins).kolu + "/packages/surface-app/nix/commit-stamp.nix") { };

      # The build commit, stamped into BOTH the client bundle (the build
      # derivation's SURFACE_APP_COMMIT env) and the server wrapper, so the
      # freshness rail shows one consistent `srv · client` commit rather than
      # a sandbox-built `dev` client beside a git-resolved server. The rev
      # resolution (clean tree → short rev; dirty/non-flake → "dev") now comes
      # from surface-app's commit-stamp.nix rather than being repeated here.
      commitHash = stamp.revFromSelf self;

      # The agent's baked BUILD_ID. Platform-independent BY CONSTRUCTION — it
      # hashes the agent's SOURCE closure, not a derivation (see
      # `mkDaemonIdentity` in default.nix) — so ONE value answers for every
      # system: no per-system map for the monitor to select from, and a
      # cross-arch host is a comparison rather than a special case. Computed
      # once, from one system's pkgs (only `lib.fileset` is needed).
      agentBuildId = (import ./default.nix {
        pkgs = perSystemAttrs."x86_64-linux".pkgs;
        inherit commitHash;
      }).drishtiAgentBuildId;

      # The osfacts source kolu pins, and therefore the one the overlay's
      # `osfacts` and `osfacts-client` come from; one definition in
      # nix/osfacts-source.nix. The module export below presets THAT package so
      # a host's helper and agent are one revision.
      osfactsSrc = import ./nix/osfacts-source.nix;
    in
    {
      packages = eachSystem ({ pkgs, b2n }:
        let
          drvs = import ./default.nix { inherit pkgs b2n commitHash; };

        in
        {
          # `nix run github:srid/drishti -- user@host` → the monitor.
          default = drvs.drishti;
          inherit (drvs) drishti drishti-agent drishti-client drishtiBuilt drishtiAgentBuilt;
          # The ASSEMBLED agent source — what a remote resolves the agent from,
          # what the monitor bakes as SURFACE_AGENT_FLAKE_REF, and the `source:`
          # input of the `publish-closures` CI job (which reads its
          # `binary-cache.json` + `commit-hash` for the cache, the index and the
          # revision key). Exposed per system because the copy step is a
          # derivation, though its contents are system-independent.
          agent-flake-source = drvs.agentFlakeSource;
          # @kolu/* source paths — exposed so `nix build .#kolu-surface`
          # realizes the store path used by the dev shell's hydrate hook.
          kolu-surface = pkgs.kolu-surface;
          kolu-surface-remote = pkgs.kolu-surface-remote;
          kolu-surface-map = pkgs.kolu-surface-map;
          # Process/socket fact sampler + its zero-dependency TypeScript face,
          # pinned together from kolu's unmerged osfacts-plan branch.
          osfacts = pkgs.osfacts;
          osfacts-client = pkgs.osfacts-client;
          # bun2nix CLI — `nix run .#bun2nix -- -l bun.lock -o bun.nix`
          # regenerates the lockfile-derived nix expression.
          bun2nix = b2n.bun2nix;
        });

      # The agent identity the monitor expects, system-independent (see above).
      # `just dev` exports it as DRISHTI_AGENT_BUILD_ID, `just ci::drv-stability`
      # probes it, and the wrapper bakes it — one value, three readers.
      inherit agentBuildId;

      # `nix flake check` evaluates this on every Linux system and the `nix`
      # CI node builds it. It exists because `nix flake check` alone only
      # proves the attribute is module-shaped: a function returning a function
      # passed it. This evaluates a real NixOS config with the exported module,
      # enabled and disabled, and asserts the socket, group and package.
      checks = eachSystem ({ pkgs, ... }:
        pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
          let
            system = pkgs.stdenv.hostPlatform.system;
            evalWith = enable:
              (import (pkgs.path + "/nixos/lib/eval-config.nix") {
                inherit system;
                modules = [
                  self.nixosModules.osfacts-privileged
                  { services.osfacts-privileged.enable = enable; }
                ];
              }).config;
            enabled = evalWith true;
            disabled = evalWith false;
            expected = self.packages.${system}.osfacts.outPath;
            fail = message: throw "osfacts module check: ${message}";
          in
          {
            osfacts-module =
              pkgs.runCommand "osfacts-module-check" { } (
                if
                  enabled.services.osfacts-privileged.package.outPath
                  != expected
                then fail "the enabled module does not use this flake's osfacts"
                else if !(enabled.users.groups ? osfacts-privileged)
                then fail "the enabled module did not create the access group"
                else if !(enabled.systemd.sockets ? osfacts-privileged)
                then fail "the enabled module did not define the socket"
                else if disabled.systemd.sockets ? osfacts-privileged
                then fail "the disabled module still defines the socket"
                else if disabled.users.groups ? osfacts-privileged
                then fail "the disabled module still creates the group"
                else ''
                  test -e ${enabled.systemd.units."osfacts-privileged.socket".unit}
                  touch $out
                ''
              );
          }
        )
      );

      # The opt-in privileged helper's NixOS module, from the same osfacts
      # revision as the agent's binary. Off by default; enabling it creates
      # the access group and the socket/service units.
      nixosModules.osfacts-privileged = { pkgs, ... }: {
        imports = [
          (import (osfactsSrc + "/nix/module.nix") {
            defaultPackage =
              self.packages.${pkgs.stdenv.hostPlatform.system}.osfacts;
          })
        ];
      };

      # home-manager module — runs the monitor as a systemd user service on
      # Linux and a launchd LaunchAgent on macOS. System-independent; the
      # consumer supplies `services.drishti.package` per their system.
      homeManagerModules.default = import ./nix/home/module.nix;

      # `nix fmt` — format *.nix files only.
      formatter = eachSystem ({ pkgs, ... }: pkgs.nixpkgs-fmt);

      devShells = eachSystem ({ pkgs, b2n }:
        {
          default = import ./shell.nix { inherit pkgs; };
        });
    };
}
