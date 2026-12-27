{
  description = "Colibri <-> Letta bridge for household residents";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: {
        default = pkgs.stdenv.mkDerivation {
          pname = "colibri-bridge";
          version = "0.1.0";
          src = ./.;
          nativeBuildInputs = [ pkgs.makeWrapper ];
          installPhase = ''
            mkdir -p $out/lib/colibri-bridge $out/bin
            cp colibri-bridge.mjs $out/lib/colibri-bridge/
            makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/colibri-bridge \
              --add-flags "$out/lib/colibri-bridge/colibri-bridge.mjs"
          '';
        };
      });
    };
}
