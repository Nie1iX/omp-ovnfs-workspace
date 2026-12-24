# omp-ovnfs-workspace

An [OMP](https://github.com/can1357/oh-my-pi) extension that gives coding agents Orca-style workspace isolation on top of [ovnfs](https://github.com/dxbednarczyk/ovnfs) copy-on-write checkouts — plus a persistent cross-session workspace registry that external tools (status bars, terminal multiplexers, panel plugins) can consume.

## What it does

- **Non-destructive isolation.** Before the first edit to a primary Git checkout, `workspace_start` creates an owned `omp-ws-<task>-<id>` ovnfs checkout and routes relative file tools and Bash into it. The OMP session, journal, and chat stay in the original directory; the user's checkout is never touched. Writes targeting the primary checkout are blocked with a repair hint.
- **Base selection.** `base: "current"` (default) branches off the exact source state including uncommitted work; `base: "origin"` fetches and branches off the remote default branch tip — the clean base for MR/PR pipeline work; any other string is an explicit revision. `take` carries individual working-tree files into a rev-based checkout.
- **PR pipeline.** `workspace_pr` pushes the task branch to origin and creates or links the pull request via `gh` — **without removing the checkout**. The workspace stays active for the whole CI/review loop: commit fixes, re-run `workspace_pr` (or plain `git push`), finish only at a terminal state (merge, close, explicit handoff).
- **Cross-session registry.** Every workspace is mirrored to `~/.omp/agent/ovnfs-workspaces/<name>.json` — versioned, atomically written, heartbeat-refreshed on every agent turn. External consumers get owner session id, checkout path, branch, base commit, PR link, and process occupancy. Stale heartbeat means *unknown*, never permission to delete.
- **Visibility.** `workspace_list` tool and `/workspace-list` command show every registered workspace across sessions: active/paused, owner, branch, PR, live processes, missing checkouts.
- **Conservative finish.** `workspace_finish` (default `keep-branch`) exports the task branch into the source repository without touching its working tree, then removes the checkout. Dirty or process-occupied checkouts are kept by design; `land`/`discard` are user-only slash commands with confirmation. There is no automatic force-removal anywhere.

## Install

```sh
ln -s "$PWD/ovnfs-workspace.ts" ~/.omp/agent/extensions/ovnfs-workspace.ts   # from the repo root
```

Then start OMP. The extension requires `ovnfs` on PATH; `workspace_pr` additionally requires `gh` (GitHub) — other forges are not supported yet.

## Typical flow

```
workspace_start { task: "fix-parser", base: "origin" }   # clean MR base
# ...edit, verify with the project's own checks...
workspace_pr { title: "Fix parser overflow", body: "..." }  # push + PR, workspace stays
# ...review feedback arrives...
# commit fix, workspace_pr again (idempotent)
# PR merged → workspace_finish (or the user runs /workspace-finish)
```

## Verification harness

`bash harness/run.sh` — loads the extension with a mock ExtensionAPI but real `git`/`ovnfs` processes, a real bare origin remote, and a stateful fake `gh`. 27 assertions cover the lifecycle, the rewrite hook, dirty-protection, PR creation/idempotency, registry writes and cleanup, `base`/`take` semantics, and misuse guards. Run it after any extension change.

## Known limitations

- `eval`, `task`, `debug`, `ast_edit` fail closed while a workspace is active: OMP does not yet expose per-tool execution scoping to extensions ([upstream issue #24250](https://github.com/can1357/oh-my-pi/issues/24250)). `/workspace-unscoped open|read-open|strict` tunes the trade-off.
- One active workspace per session.
- `workspace_pr` is GitHub-only (`gh`).
- The extension uses deep host imports (`createCommitPrelude`, `shutdownStaleClients`) that are version-fragile; developed against OMP 19.8.x.
