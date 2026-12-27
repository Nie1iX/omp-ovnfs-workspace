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
  (`keep-branch`), refuses to drop dirty or in-use checkouts, and clears stale records when
  a checkout was already removed externally. `check` previews blockers and next steps
  without changing anything. Finishing does not push or change the PR.
- **`workspace_exit` / `workspace_resume`** — pause routing to the checkout or resume
  the same checkout. Neither takes a task name or creates a new checkout.
- **`workspace_pr`** — push the task branch and create or link a PR/MR via `gh` or `glab`
  without tearing the workspace down. It records the link for the CI/review loop.
  OSC 7 only tells Tern which checkout to show; it does not publish commits.
- **`workspace_list` / `/workspace-list`** — shows the extension version loaded in this
  session and the version last reported by each workspace owner, alongside state, branch,
  PR, live processes, and missing checkouts. Older records may not report a version.
- **`workspace_sweep` / `/workspace-sweep`** — read-only cleanup preview.
  **`/workspace-sweep --apply`** removes only registry entries whose checkouts are absent
  from both OVNFS and disk, with no live processes found and a verified free owner lease.
  Unknowns are kept. Sweep never removes checkouts, branches, or session journals.
  Use `workspace_finish` for existing checkouts.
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
went missing, or `0 workspaces` when the registry is empty. The hover card lists
the workspaces, with links to their PRs.
Clicking the widget pins the floating card without changing tabs. Click a workspace name to
focus its owning OMP session, or use the expand icon for the full panel in a
centered preview, with a close button in its header.
The broom icon (**Sweep…**) previews orphaned registry entries and asks before removing the confirmed records
on the selected host. It requires the OMP extension installed there as shown below.
The full panel is also available from **Open OMP workspaces** in the palette.

![OMP Workspaces widget card](docs/widget-card.png)

### Remote windows

A plugin's **window half** (commands, key bindings) runs on the machine
showing the Tern window; its **host half** (the panel block, the widget)
runs where the panes do. For a window attached to a remote host the widget
and panel come from the host; clicking the widget pins the card in the current window.

Install the plugin on **both** machines to get the full UI remotely:

```sh
# on the machine whose panes run (the host)
tern plugin link /path/to/omp-ovnfs-workspace/tern-plugin
# on the machine showing the windows (your local laptop)
tern plugin install github.com/Nie1iX/omp-ovnfs-workspace/tern-plugin
```

Without it on the window machine, the host half still shows the panel block
and the widget with its native card, but the card buttons and palette command need the
window half.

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

For an interactive OMP session in Tern, Files (when following the pane), the branch chip,
and Review Changes follow the active workspace. Pausing or finishing restores the session's
original folder in Tern without moving the OMP session itself.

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
