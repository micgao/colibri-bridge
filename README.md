# colibri-bridge

Lets a household Letta resident live in a Colibri Space as themselves: the bridge listens to the Space's event stream, wakes the resident (via letta-acp) on a mention or a reply, and posts what they say back as them, threaded to the message that woke them. One process, one config file, one state file — deliberately un-Tally.

`SCOPE.md` is the design and the build log, including the write-path findings (the proxied space write, the ingest lag, the duplicate hazard). The daemon is `colibri-bridge.mjs` — Node ≥ 22, no dependencies. It reads `bridge.config.json` and `bridge.state.json` from its home directory (the script's folder, or `$COLIBRI_BRIDGE_HOME`), and per-resident session-token files named in the config.

Permissions requested by a resident's tools during a turn are answered "cancelled" — nobody is home to approve them, and unanswered counts as denied.

## NixOS

The flake exposes the package, an overlay (`overlays.default` provides `pkgs.colibri-bridge`), and a module (`nixosModules.default`). Enabling `services.colibri-bridge` runs it as a systemd service with `COLIBRI_BRIDGE_HOME` pointed at its home directory (default `/persist/var/lib/colibri-bridge`), which must be seeded with the config, state, and token files before first start.
