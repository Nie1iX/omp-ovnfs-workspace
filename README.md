# omp-ovnfs-workspace

Workspace isolation for [OMP](https://github.com/can1357/oh-my-pi) agent sessions, built on
`ovnfs` checkouts — plus a live workspace panel for the
[Tern](https://github.com/stencil-hq/tern) terminal.

An agent task gets its own `omp-ws-<task>-<id>` checkout of your repository. The session
and its journal stay in the original directory while ordinary file tools and Bash are routed
into the checkout, so parallel agent sessions — and you — never share a working tree. Your
uncommitted changes in the primary checkout are never modified, never merged away, never
force-removed.

## What you get

- **`workspace_start` / `workspace_finish`** — enter a checkout for a task, leave it at a
  terminal state. `finish` preserves committed work in the source repository by default
  (`keep-branch`), refuses to drop dirty or in-use checkouts, and reconciles cleanly when a
  checkout was already removed outside the extension instead of soft-locking the session.
- **`workspace_pr`** — push the task branch and create or update the pull request without
  tearing the workspace down. Idempotent: stays in the loop for the whole CI/review cycle.
  Requires `gh` for creation; plain pushes work without it.
- **`workspace_list` / `/workspace-list`** — every registered workspace across all agent
  sessions on the machine: state, owner, branch, PR, live processes, missing checkouts.
- **`workspace_sweep` / `/workspace-sweep`** — evidence-based cleanup evaluation. A
  workspace is a *remove candidate* only when removal provably loses nothing: no live
  processes, no uncommitted dirt, no task commits or everything pushed to origin, and an idle
  owner session. Everything else is kept with the blockers listed. **Sweep never removes
  anything** — unknown never means removable.
- **Dirt detection with provenance** — your own uncommitted baseline changes are not "task
  dirt"; only divergence the task itself introduced gates pushing and finishing.
- **A shared registry** (`~/.omp/agent/ovnfs-workspaces/*.json`) written atomically with a
  heartbeat on every agent turn — the integration point for external tooling. A stale
  heartbeat means the owner is idle or gone; it is never evidence that deletion is safe.

## The Tern panel

`tern-plugin/` is a Tern plugin rendering the registry as a live panel: every workspace of
every session, active/paused/missing, PR number **and state** (refreshed from `gh` once a
minute), live process count per checkout, and heartbeat age. Keys: `↑↓`/`kj` move,
`⏎` open the PR, `y` copy the checkout path, `r` refresh.

![OMP Workspaces panel](docs/panel.png)

The same host half also offers an **OMP Workspaces widget** for Tern's widget
bar (palette › **Edit widgets…**, or `widgets set omp-workspaces/workspaces`):
a compact `active/total · missing` line with a warning tone when checkouts
went missing, and a hover card listing the workspaces — PR rows are links.
Clicking the widget opens the panel as a tab. It updates every 5 seconds from
the registry and shows up in every window attached to the host.

![OMP Workspaces widget card](docs/widget-card.png)

### Session sidebar

With vertical tabs / the Rail layout, the window half also mounts a
**Workspaces** list into the session sidebar (`sidebar.panel`), below the
tab list: the same workspace rows — state dot, task, project, PR number,
age — with a heading `Workspaces · A/N active · M missing`. Click a row to
open its PR (or copy its checkout path when it has none); click the heading
to open the panel tab. The list updates every 5 seconds from the registry.

In horizontal-tab layouts the sidebar is hidden by Tern itself; the panel
tab and the widget cover those. The sidebar mount is the supported
integration point: Tern's plugin API does not let a plugin replace the
session/tab rows of the sidebar, only mount its own block there.

![OMP Workspaces in the session sidebar](docs/sidebar.png)

### Remote windows

A plugin's **window half** (commands, key bindings, the sidebar mount) runs
on the machine showing the Tern window; its **host half** (the panel block,
the widget) runs where the panes do. For a window attached to a remote host
the widget and panel come from the host, and the window half talks to the
host half over host messages (`cx.hosts:send(nil, { op = "rows" })`), so
the sidebar list shows the registry of the host whose panes are shown.

Install the plugin on **both** machines to get the full UI remotely:

```sh
# on the machine whose panes run (the host)
tern plugin link /path/to/omp-ovnfs-workspace/tern-plugin
# on the machine showing the windows (your local laptop)
tern plugin install github.com/Nie1iX/omp-ovnfs-workspace/tern-plugin
```

Without it on the window machine, the host half still shows the panel block
and widget, but window-side actions (click on the widget, palette command,
sidebar) are absent there.

## Requirements

- Linux (process-occupancy scanning reads `/proc`)
- `ovnfs` CLI and a fused-mounted checkout setup
- OMP (the extension uses deep host APIs; version drift may need small fixes — see the header
  of `ovnfs-workspace.ts`)
- `gh` CLI, optional — only for PR creation and PR state display
- For the panel: Tern 1.x with plugin support

## Install

```sh
# The agent extension
ln -s "$PWD/ovnfs-workspace.ts" ~/.omp/agent/extensions/ovnfs-workspace.ts

# The Tern panel (optional)
cd tern-plugin && tern plugin link .
```

Then, in an agent session, ask for a task workspace — or the agent enters one on its own when
direct edits to the primary checkout are blocked. In Tern, open the panel from the palette
(**Open OMP workspaces**) or `alt+shift+cmd+w`.

## Verification harness

`harness/` exercises the extension end to end against fixture repositories — lifecycle,
rewrite hooks, dirty-refusal, PR creation and idempotency, the registry, dirt provenance,
external-removal reconciliation, misuse guards, and sweep verdicts — without touching any
real project, using a fake `gh`:

```sh
bash harness/run.sh   # 40+ assertions, PASS/FAIL per line
```

The panel has its own headless test: `cd tern-plugin && tern plugin test .` renders the
panel in both themes against the live registry and checks key surface content.

## License

MIT — see [LICENSE](LICENSE).
