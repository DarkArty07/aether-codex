#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
bin_dir=${AETHER_CODEX_BIN_DIR:-"$HOME/.local/bin"}
dest="$bin_dir/aeth-codex"
launcher="$root/aeth-codex"

# Comprobar el destino antes de cambiar la configuración de Codex.
if [[ -e $dest || -L $dest ]]; then
  if [[ ! -L $dest || $(readlink -f -- "$dest") != "$launcher" ]]; then
    printf 'Ya existe %s. Se conserva sin cambios.\n' "$dest" >&2
    exit 1
  fi
fi
[[ -x $launcher ]] || { echo 'Falta el ejecutable aeth-codex en la raíz del paquete.' >&2; exit 1; }
mkdir -p -- "$bin_dir"
codex plugin marketplace add "$root" --json
codex plugin add aether-codex@aether-local --json
"$launcher" --check
if [[ ! -L $dest ]]; then ln -sT -- "$launcher" "$dest"; fi
printf 'Lanzador instalado en %s\n' "$dest"
if [[ $(command -v aeth-codex || true) != "$dest" ]]; then
  printf 'Revisa el orden de PATH o ejecuta %q directamente.\n' "$dest" >&2
fi
echo 'Abre un proyecto Git y ejecuta aeth-codex. Revisa los hooks de Aether en /hooks.'
