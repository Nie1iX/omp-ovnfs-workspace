--!strict
-- The `panel` block and the widget bar widget: ovnfs workspaces of every
-- OMP agent session on this machine, read from the shared registry at
-- ~/.omp/agent/ovnfs-workspaces and refreshed every few seconds.
--
-- Panel keys: ↑/↓ (or k/j) move, Home/End jump, Enter (or o) opens the
-- pull request, y copies the checkout path, r refreshes.

local ui = tern.ui
local registry = require("./lib/registry")

-- Aliases keep the call sites unchanged; the implementations live in
-- lib/registry.luau.
local age = registry.age
local load_rows = registry.load_rows

local POLL_MS = 3000

-- The registry is written atomically by the omp-ovnfs-workspace extension:
-- one <name>.json per workspace, heartbeat-updated on every agent turn.
-- A stale heartbeat means the owner session is idle or gone — it is never
-- evidence that deleting the checkout is safe.


type Ws = {
	key: string,
	owner: string?,
	task: string,
	branch: string,
	source: string,
	path: string,
	url: string?,
	pr: number?,
	active: boolean,
	missing: boolean,
	updated: number,
}

type State = {
	cx: BlockCx,
	rows: { Ws }?,
	cursor: string?,
	problem: string?,
	fetched: number?,
	timer: TimerHandle?,
	-- Workspace key -> PR state ("OPEN"/"MERGED"/"CLOSED") and live process
	-- count, filled asynchronously: gh calls and /proc scans run off-thread.
	prstates: { [string]: string },
	procs: { [string]: number },
	prscanned: number,
	procscanning: boolean,
	prscanning: boolean,
}

-- A pane ID survives Restart; the state object identifies this block run.
local running: { [number]: State } = {}

local function retire(state: State)
	if running[state.cx.pane] == state then
		running[state.cx.pane] = nil
	end
	if state.timer then
		state.timer:cancel()
		state.timer = nil
	end
	state.rows = nil
	state.cursor = nil
	state.problem = nil
	state.fetched = nil
end

-- Check this run first, not just its pane: Restart reuses the pane ID.
-- Blocks have no close hook, so callbacks also retire a disappeared pane.
local function alive(state: State): boolean
	if running[state.cx.pane] ~= state then
		return false
	end
	for _, p in tern.pane.list() do
		if p.pane == state.cx.pane then
			return true
		end
	end
	retire(state)
	return false
end

-- gh is called once per pull request, off-thread; results land keyed by
-- workspace so a row disappearing mid-scan is harmless. PR states change
-- slowly, so scans run at most once a minute unless forced (key r).
local PR_SCAN_S = 60

local function scan_prs(state: State, force: boolean)
	if state.prscanning then
		return
	end
	local now = os.time()
	if not force and now - state.prscanned < PR_SCAN_S then
		return
	end
	local jobs: { { key: string, url: string } } = {}
	for _, ws in state.rows or {} do
		if ws.url then
			table.insert(jobs, { key = ws.key, url = ws.url })
		end
	end
	if #jobs == 0 then
		return
	end

	state.prscanning = true
	state.prscanned = now
	local pending = #jobs
	local succeeded = 0
	for _, job in jobs do
		local ok = pcall(tern.process.run, { "gh", "pr", "view", job.url, "--json", "state" }, { timeout_ms = 10000 }, function(result)
			pending -= 1
			if pending == 0 then
				state.prscanning = false
				-- A fully failed scan (offline, gh missing, cold start) retries
				-- in 15 seconds instead of the full cadence.
				if succeeded == 0 then
					state.prscanned = now - PR_SCAN_S + 15
				end
			end
			if not alive(state) then
				return
			end
			if result.status == 0 then
				local okj, data = pcall(tern.json.decode, result.stdout)
				if okj and type(data) == "table" and type(data.state) == "string" then
					state.prstates[job.key] = data.state
					succeeded += 1
				end
			end
			state.cx:render()
		end)
		if not ok then
			pending -= 1
			if pending == 0 then
				state.prscanning = false
			end
		end
	end
end

-- Live process count per checkout: readlink of every /proc/*/cwd, matched
-- by path prefix. One small process per scan; other users' processes fail
-- readlink silently and simply do not count.
local function scan_procs(state: State)
	if state.procscanning then
		return
	end
	state.procscanning = true
	local paths: { { key: string, path: string } } = {}
	for _, ws in state.rows or {} do
		if not ws.missing and #ws.path > 1 then
			table.insert(paths, { key = ws.key, path = ws.path })
		end
	end
	if #paths == 0 then
		state.procscanning = false
		return
	end
	-- One ls process, no per-entry spawns: a readlink loop spawns ~500
	-- processes and its completion never arrived in the daemon, and uutils
	-- readlink aborts at the first failing argument (most /proc cwds of
	-- other users do fail), so neither multi-arg readlink nor the loop work.
	-- Unreadable entries lack the arrow and are skipped by the parse.
	local ok = pcall(tern.process.run, { "sh", "-c", "ls -l /proc/[0-9]*/cwd 2>/dev/null" }, { timeout_ms = 5000 }, function(result)
		state.procscanning = false
		-- No status check: ls exits nonzero when any entry is unreadable,
		-- which is most entries of other users on perfectly good output.
		if not alive(state) then
			return
		end
		local counts: { [string]: number } = {}
		for line in string.gmatch(result.stdout, "[^\n]+") do
			local target = string.match(line, "/cwd %-> (.+)$")
			if target then
				for _, item in paths do
					if target == item.path or string.sub(target, 1, #item.path + 1) == item.path .. "/" then
						counts[item.key] = (counts[item.key] or 0) + 1
					end
				end
			end
		end
		state.procs = counts
		state.cx:render()
	end)
	if not ok then
		state.procscanning = false
	end
end

local function refresh(state: State)
	if not alive(state) then
		return
	end
	local rows, problem = load_rows()
	if rows then
		state.rows = rows
		state.problem = problem
		state.fetched = os.time()
		-- Keep the cursor on a row that still exists.
		local found = false
		for _, ws in rows do
			found = found or ws.key == state.cursor
		end
		if not found then
			state.cursor = if rows[1] then rows[1].key else nil
		end
	else
		state.problem = problem or "cannot read the registry"
	end
	state.cx:render()
	scan_procs(state)
	scan_prs(state, false)
end

-- One pending timer per live run, canceled explicitly when it is replaced.
local function poll(state: State)
	if not alive(state) or state.timer then
		return
	end
	state.timer = tern.timer(POLL_MS, function()
		if not alive(state) then
			return
		end
		state.timer = nil
		refresh(state)
		poll(state)
	end)
end

local function index_of(state: State): number
	for i, ws in state.rows or {} do
		if ws.key == state.cursor then
			return i
		end
	end
	return 0
end

-- The list is keyed `panel`: its id is `main.panel` and each row's
-- `main.panel.<name>`, the ids `selected` and its events use.
local LIST_ID = "main.panel."

-- How many rows the list shows before it scrolls itself.
local function list_lines(cx: BlockCx): number
	return math.max(4, math.floor((cx.rows - 4) * 0.72))
end

local function list_view(state: State): Node
	local items: { Item } = {}
	for _, ws in state.rows or {} do
		local label: { Span | string } = {}
		if ws.missing then
			table.insert(label, ui.span("missing  ", "error"))
		elseif ws.active then
			table.insert(label, ui.span("active  ", "success"))
		else
			table.insert(label, ui.span("paused  ", "muted"))
		end
		table.insert(label, ui.span(ws.task .. "  ", "strong"))
		table.insert(label, ui.span(ws.source, "muted"))
		local value: { Span | string } = {}
		if ws.pr then
			local prstate = state.prstates[ws.key]
			if prstate == "MERGED" then
				table.insert(value, ui.span("#" .. ws.pr .. " merged  ", "success"))
			elseif prstate == "OPEN" then
				table.insert(value, ui.span("#" .. ws.pr .. " open  ", "accent"))
			elseif prstate == "CLOSED" then
				table.insert(value, ui.span("#" .. ws.pr .. " closed  ", "muted"))
			else
				table.insert(value, ui.span("#" .. ws.pr .. "  ", "accent"))
			end
		end
		local nproc = state.procs[ws.key]
		if nproc and nproc > 0 then
			table.insert(value, ui.span(nproc .. " proc  ", "warning num"))
		end
		table.insert(value, ui.span(age(ws.updated), "muted num"))
		table.insert(items, {
			label = label,
			value = value,
			icon = "box",
			tone = if ws.missing or not ws.active then "muted" else nil,
		})
	end
	local list = ui.list(items)
	local kids = list.c or {}
	for i, ws in state.rows or {} do
		local p: { [string]: any } = kids[i].p or {}
		p.key = ws.key
		kids[i].p = p
	end
	local p: { [string]: any } = list.p or {}
	p.key = "panel"
	p.selected = if state.cursor then LIST_ID .. state.cursor else nil
	p.empty = { ui.span("No OMP workspaces registered yet.", "muted") }
	p.max = { lines = list_lines(state.cx) }
	list.p = p
	return list
end

-- The dock: counts, freshness, the keys.
local function dock_view(state: State): Node
	local rows = state.rows or {}
	local active = 0
	for _, ws in rows do
		if ws.active and not ws.missing then
			active += 1
		end
	end
	local status: { Span | string } = { ui.span(#rows .. " workspaces", "strong"), ui.span("  " .. active .. " active", "muted") }
	if state.fetched then
		table.insert(status, ui.span("  updated " .. os.date("%H:%M:%S", state.fetched), "muted"))
	end
	local lines: { Node } = { ui.text(status) }
	if state.problem then
		table.insert(lines, ui.text({ ui.span(state.problem, "warning") }))
	end
	table.insert(
		lines,
		ui.text({
			ui.span("↑↓ move  ⏎ open PR  y copy path  r refresh", "dim"),
		})
	)
	return ui.col({ ui.lines(lines) })
end

local function selected(state: State): Ws?
	return (state.rows or {})[index_of(state)]
end

local function open_selected(state: State, cx: BlockCx)
	local ws = selected(state)
	if ws and ws.url then
		cx:open(ws.url)
	end
end

local function copy_path(state: State, cx: BlockCx)
	local ws = selected(state)
	if ws then
		cx:copy(ws.path)
	end
end

local function move(state: State, to: number)
	local rows = state.rows or {}
	local ws = rows[math.clamp(to, 1, math.max(1, #rows))]
	if ws then
		state.cursor = ws.key
	end
end

-- The widget bar widget: one compact line for every window attached to
-- this host — active/total, warning tone when a checkout went missing — and
-- a card listing the workspaces (PR rows are links). A click pins the card.
-- Polling is independent of the panel block: the widget has to live
-- even when no panel is open. The widget renders on the host, so it reaches
-- every window attached to it, remote ones included.

local WIDGET_POLL_MS = 5000
local widget_rows: { Ws }? = nil
local widget_timer: TimerHandle? = nil

local function widget_poll()
	widget_timer = tern.timer(WIDGET_POLL_MS, function()
		widget_timer = nil
		widget_rows = load_rows()
		tern.chrome.refresh()
		widget_poll()
	end)
end

tern.on("unload", function()
	if widget_timer then
		widget_timer:cancel()
		widget_timer = nil
	end
end)

tern.chrome.widget("workspaces", {
	name = "OMP Workspaces",
	description = "OMP agent workspaces across sessions",
	icon = "box",
	styles = { "text", "bar" },
	render = function()
		local rows = widget_rows or {}
		local summary = if widget_rows then #rows .. " workspaces" else "Workspaces unavailable"
		local active, missing = 0, 0
		for _, ws in rows do
			if ws.missing then
				missing += 1
			elseif ws.active then
				active += 1
			end
		end
		local text = if #rows == 0 then summary else active .. "/" .. #rows .. " active"
		if missing > 0 then
			text = text .. " · " .. missing .. " missing"
		end
		local card: { WidgetCardRow } = { {
			id = "header-actions",
			heading = true,
			text = summary,
			actions = { { id = "sweep", label = "Sweep…" }, { id = "expand", label = "Expand" } },
		} }
		for i, ws in rows do
			if i > 12 then
				table.insert(card, { text = "+" .. (#rows - 12) .. " more — Expand to see all" })
				break
			end
			local parts = { ws.source }
			if ws.pr then
				table.insert(parts, "#" .. ws.pr)
			end
			table.insert(parts, age(ws.updated))
			local row: WidgetCardRow = {
				id = ws.key,
				label = if ws.owner then nil else ws.task,
				actions = if ws.owner then { { id = "session", label = ws.task } } else nil,
				text = table.concat(parts, " · "),
				tone = if ws.missing then "warn" elseif ws.active then "ok" else "muted",
			}
			if ws.url then
				row.href = ws.url
			end
			table.insert(card, row)
		end
		return {
			text = text,
			tone = if not widget_rows or missing > 0 then "warn" elseif #rows == 0 then "muted" else "ok",
			value = if #rows > 0 then active / #rows else 0,
			title = "OMP workspaces",
			card = card,
		}
	end,
})

widget_rows = load_rows()
widget_poll()

local SWEEP_TIMEOUT_MS = 120000

local function find_widget_row(key: string): Ws?
	for _, ws in widget_rows or {} do
		if ws.key == key then
			return ws
		end
	end
	return nil
end

tern.on("widget_action", function(ev: WidgetActionEvent, cx: EffectCx)
	if ev.widget ~= "workspaces" then
		return
	end
	local prefix = "tern-omp-workspaces:"
	if ev.row == "header-actions" and (ev.act == "expand" or ev.act == "sweep") then
		cx:open(prefix .. ev.act)
	elseif ev.act == "session" and string.match(ev.row, "^omp%-ws%-[a-z0-9%-]+$") then
		cx:open(prefix .. "session/" .. ev.row)
	end
end)

tern.on("message", function(ev: HostMessage, _cx: EffectCx)
	local data = ev.data
	if type(data) ~= "table" then
		return nil
	end
	if data.op == "workspace-owner" and type(data.key) == "string" then
		local ws = find_widget_row(data.key)
		return { owner = if ws then ws.owner else nil }
	end
	if data.op ~= "sweep" then
		return nil
	end
	local command = "/workspace-sweep"
	if data.names ~= nil then
		if type(data.names) ~= "table" or #data.names == 0 then
			return { error = "No registry entries confirmed." }
		end
		for _, name in data.names do
			if type(name) ~= "string" or not string.match(name, "^omp%-ws%-[a-z0-9%-]+$") then
				return { error = "Invalid workspace name." }
			end
		end
		command ..= " --apply " .. table.concat(data.names, " ")
	end
	local home = tern.getenv("HOME") or ""
	local agent_dir = tern.getenv("PI_CODING_AGENT_DIR") or (home .. "/.omp/agent")
	local ext = agent_dir .. "/extensions/ovnfs-workspace.ts"
	if not tern.fs.exists(ext) then
		return { error = "Install the OMP workspace extension on this host first." }
	end
	local started, process = pcall(tern.process.run, { "omp", "--offline", "--trusted-extension", ext, "-p", command }, {
		cwd = home,
		timeout_ms = SWEEP_TIMEOUT_MS,
	})
	if not started then
		return { error = "Could not start OMP on this host: " .. tostring(process) }
	end
	process:next(function(result, err)
		if not result or result.status ~= 0 then
			ev:reply({ error = err or "OMP could not run workspace cleanup." })
			return
		end
		local ok, reply = pcall(tern.json.decode, result.stdout)
		if not ok or type(reply) ~= "table" or type(reply.eligible) ~= "table" or type(reply.removed) ~= "table" then
			ev:reply({ error = "This host needs an updated OMP workspace extension." })
			return
		end
		if #reply.removed > 0 then
			widget_rows = load_rows()
			tern.chrome.refresh()
		end
		ev:reply(reply)
	end)
	return nil
end)

tern.block.define("panel", {
	init = function(cx: BlockCx, _args: { string }, _saved: any): State
		local previous = running[cx.pane]
		if previous then
			retire(previous)
		end
		local state: State = {
			cx = cx,
			rows = nil,
			cursor = nil,
			problem = nil,
			fetched = nil,
			timer = nil,
			prstates = {},
			procs = {},
			prscanned = 0,
			procscanning = false,
			prscanning = false,
		}
		running[cx.pane] = state
		refresh(state)
		poll(state)
		return state
	end,

	title = function(state: State): string?
		if state.rows then
			return "OMP Workspaces (" .. #state.rows .. ")"
		end
		return "OMP Workspaces"
	end,

	view = function(state: State, _cx: BlockCx): BlockView
		local main: Node
		if state.rows then
			main = list_view(state)
		elseif state.problem then
			main = ui.card({ ui.span("OMP Workspaces", "strong") }, { ui.md(state.problem) })
		else
			main = ui.progress(nil, "Loading workspaces…")
		end
		-- A region draws its root node's children, not the root itself, so the
		-- view sits inside a column.
		return { main = ui.col({ main }), dock = if state.rows then dock_view(state) else nil }
	end,

	key = function(state: State, key: Key, cx: BlockCx): boolean?
		if key.ctrl or key.alt or key.meta then
			return false
		end
		local rows = state.rows or {}
		local i = index_of(state)
		local k = key.text or key.name
		if key.name == "up" or k == "k" then
			move(state, i - 1)
		elseif key.name == "down" or k == "j" then
			move(state, i + 1)
		elseif key.name == "page_up" then
			move(state, i - 10)
		elseif key.name == "page_down" then
			move(state, i + 10)
		elseif key.name == "home" or k == "g" then
			move(state, 1)
		elseif key.name == "end" or k == "G" then
			move(state, #rows)
		elseif key.name == "enter" or k == "o" then
			open_selected(state, cx)
		elseif k == "y" then
			copy_path(state, cx)
		elseif k == "r" then
			refresh(state)
			scan_prs(state, true)
		else
			return false
		end
		return true
	end,

	event = function(state: State, ev: UiEvent, cx: BlockCx)
		if (ev.ev == "select" or ev.ev == "activate") and type(ev.item) == "string" then
			state.cursor = string.sub(ev.item, #LIST_ID + 1)
			if ev.ev == "activate" then
				open_selected(state, cx)
			end
		end
	end,

	save = function(_state: State): any
		return nil
	end,
})
