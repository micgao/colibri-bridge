{ config, lib, pkgs, ... }:

let
  cfg = config.services.colibri-bridge;
in
{
  options.services.colibri-bridge = {
    enable = lib.mkEnableOption "the Colibri <-> Letta bridge";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.colibri-bridge;
      description = "The colibri-bridge package to run.";
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "micgao";
      description = "User the bridge runs as (it spawns letta-acp as this user).";
    };

    home = lib.mkOption {
      type = lib.types.path;
      default = "/persist/var/lib/colibri-bridge";
      description = ''
        The bridge's home: bridge.config.json, bridge.state.json and the
        per-resident token files named in the config live here. Seed it
        before first start; the daemon owns it from then on.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    # Same belt letta-household wears: the home exists, owned by the
    # service user, from activation on — not only after a reboot.
    systemd.tmpfiles.rules = [ "d ${cfg.home} 0700 ${cfg.user} users -" ];

    systemd.services.colibri-bridge = {
      description = "Colibri <-> Letta bridge";
      after = [ "network-online.target" "letta-server-household.service" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];
      environment.COLIBRI_BRIDGE_HOME = cfg.home;
      serviceConfig = {
        User = cfg.user;
        ExecStart = "${cfg.package}/bin/colibri-bridge";
        Restart = "on-failure";
        RestartSec = "10s";
      };
    };
  };
}
