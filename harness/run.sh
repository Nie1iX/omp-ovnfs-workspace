#!/usr/bin/env bash
# Verification harness runner. Usage: bash harness/run.sh
# Loads the extension at the repo root with a mock ExtensionAPI but real
# git/ovnfs processes, a real bare origin remote, and a fake stateful gh.
set -u
cd "$(dirname "$0")/.."
REPO="$PWD"

# The extension resolves @oh-my-pi/pi-coding-agent upward from its own
# location; link the committed mock into place (node_modules is gitignored).
mkdir -p "$REPO/node_modules"
ln -sfn ../harness/mock/@oh-my-pi "$REPO/node_modules/@oh-my-pi"

# Pre-clean stale artifacts from crashed earlier runs (harness task names only).
shopt -s nullglob
for f in "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-alpha*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-beta*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-gamma*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-delta*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-echo*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-foxtrot*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-golf*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-hotel*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-india*.json \
         "$HOME"/.omp/agent/ovnfs-workspaces/omp-ws-orphan*.json; do
  rm -f "$f"
done
for name in $(ovnfs ls 2>/dev/null | awk '/^omp-ws-(alpha|beta|gamma|delta|echo|foxtrot|golf|hotel|orphan|india)/{print $1}'); do
  ovnfs rm "$name" >/dev/null 2>&1 || echo "warn: leftover checkout $name could not be removed" >&2
done

cd "$REPO/harness"
exec timeout 240 bun verify.ts
