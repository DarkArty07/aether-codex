#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"/..
CODEX_BIN=${CODEX_BIN:-$(readlink -f "$(command -v codex)")}
if [[ $(head -c 4 "$CODEX_BIN") != $'\x7fELF' ]]; then
  CODEX_BIN=$(find "$(dirname "$CODEX_BIN")"/.. -type f -path '*/vendor/*/bin/codex' -print -quit)
fi
test -x "$CODEX_BIN"
LAB=$(mktemp -d /var/tmp/aether-install.XXXXXXXX)
trap 'node -e "require(\"node:fs\").rmSync(process.argv[1],{recursive:true,force:true})" "$LAB"' EXIT
mkdir -p "$LAB"/{home/.codex,tmp,package}
cp scripts/offline-worker.js scripts/discovery.js "$LAB/"
if [[ $# -eq 1 ]]; then
  tar -xzf "$1" --strip-components=1 -C "$LAB/package"
else
  cp -R .agents plugins scripts aeth-codex package.json "$LAB/package/"
fi
cat > "$LAB/inside.sh" <<'INSIDE'
codex --version
export PATH="$HOME/.local/bin:$PATH"
bash /lab/package/scripts/install-local.sh
aeth-codex --check
aeth-codex --version
AETHER=$(find "$CODEX_HOME/plugins/cache" -name aether-codex -type f -path '*/bin/*' -print -quit)
test -n "$AETHER"
export PLUGIN_ROOT=$(dirname "$(dirname "$AETHER")")
mkdir project
cd project
git init -q -b main
git config user.email test@example.invalid
git config user.name Test
git -c user.email=test@example.invalid -c user.name=Test commit --allow-empty -qm Base
node /lab/discovery.js
codex mcp list --json | node -e '
const servers=JSON.parse(require("node:fs").readFileSync(0,"utf8"))
if(!servers.some(s=>s.name==="aether_codex" && s.enabled && s.transport?.command==="aeth-codex")) process.exit(1)'
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | aeth-codex --knowledge-server | node -e '
const res=JSON.parse(require("node:fs").readFileSync(0,"utf8"))
require("node:assert/strict").deepEqual(res.result.tools.map(t=>t.name),["save_memory","save_lesson"])'
echo 'Servidor local de memoria y lecciones disponible.'
export CODEX_THREAD_ID=11111111-2222-3333-4444-555555555555
node "$AETHER" doctor
codex sandbox -c 'sandbox_mode="workspace-write"' -- node "$AETHER" start > /lab/start.json
node "$AETHER" context > /lab/context.json
node -e 'if(!require("/lab/context.json").active) process.exit(1)'
printf '%s\n' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push"}}' | node "$PLUGIN_ROOT/hooks/codex.js" | grep '"deny"'
cp "$PLUGIN_ROOT/examples/tasks.md" tasks.md
codex sandbox -c 'sandbox_mode="workspace-write"' -- node "$AETHER" check tasks.md
git add tasks.md
git -c user.email=test@example.invalid -c user.name=Test commit -qm Plan
codex sandbox -c 'sandbox_mode="workspace-write"' -- node "$AETHER" prepare tasks.md --model gpt-5.4 --minutes 3 >/lab/request.json
node "$AETHER" status
node "$AETHER" stop
mkdir /lab/stubs
cat >/lab/stubs/codex <<'CODEX_STUB'
#!/bin/sh
exec /opt/bin/codex -c 'model_provider="localtest"' -c "model_providers.localtest={ name='Local test',base_url='$OPENAI_BASE_URL',wire_api='responses',env_key='OPENAI_API_KEY',request_max_retries=0,stream_max_retries=0 }" "$@"
CODEX_STUB
chmod +x /lab/stubs/codex
export PATH=/lab/stubs:$PATH
timeout 180 node /lab/offline-worker.js
INSIDE
# El montaje de /tmp también se ve bajo /lab. En Codex 0.180.0 anunciar
# ambas rutas como temporales duplica el destino del sandbox interno (#2).
espacio-wsl ejecutar --wsl 1 --hdd 0 -- bwrap --unshare-all --die-with-parent --new-session --clearenv --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind "$(readlink -f "$(command -v node)")" /opt/bin/node --ro-bind "$CODEX_BIN" /opt/bin/codex --proc /proc --dev /dev --bind "$LAB" /lab --bind "$LAB/tmp" /tmp --chdir /lab --setenv PATH /opt/bin:/usr/bin:/bin --setenv HOME /lab/home --setenv TMPDIR /tmp --setenv GIT_CONFIG_GLOBAL /dev/null --setenv LANG C.UTF-8 --setenv CODEX_HOME /lab/home/.codex -- /bin/bash -euo pipefail /lab/inside.sh
