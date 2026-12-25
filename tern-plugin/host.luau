--!strict
-- The `panel` block: ovnfs workspaces of every OMP agent session on this
-- machine, read from the shared registry at ~/.omp/agent/ovnfs-workspaces
-- and refreshed every few seconds.
--
-- Keys: ↑/↓ (or k/j) move, Home/End jump, Enter (or o) opens the pull
-- request, y copies the checkout path, r refreshes.

local ui = tern.ui

local POLL_MS = 3000

-- The registry is written atomically by the omp-ovnfs-workspace extension:
-- one <name>.json per workspace, heartbeat-updated on every agent turn.
-- A stale heartbeat means the owner session is idle or gone — it is never
-- evidence that deleting the checkout is safe.
local function registry_dir(): string
	return (tern.getenv("HOME") or "") .. "/.omp/agent/ovnfs-workspaces"
end

type Ws = {
	key: string,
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

-- Seconds since the epoch of an ISO 8601 UTC time (`2026-12-25T08:15:28.966Z`),
-- by the days-from-civil algorithm: `os.time` with a table reads local time.
local function epoch(iso: string): number?
	local y, m, d, hh, mm, ss = string.match(iso, "^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
	if not (y and m and d and hh and mm and ss) then
		return nil
	end
	local year, month, day = tonumber(y) :: number, tonumber(m) :: number, tonumber(d) :: number
	if month <= 2 then
		year -= 1
	end
	local era = year // 400
	local yoe = year - era * 400
	local doy = (153 * (if month > 2 then month - 3 else month + 9) + 2) // 5 + day - 1
	local doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
	local days = era * 146097 + doe - 719468
	return days * 86400 + (tonumber(hh) :: number) * 3600 + (tonumber(mm) :: number) * 60 + (tonumber(ss) :: number)
end

-- How long ago `t` was, compactly: `12m`, `5h`, `3d`.
local function age(t: number): string
	local s = math.max(0, os.time() - t)
	if s < 3600 then
		return math.max(1, s // 60) .. "m"
	elseif s < 86400 then
		return s // 3600 .. "h"
	end
	return s // 86400 .. "d"
end

-- The task slug: strip the omp-ws- prefix and the random suffix.
local function task_of(name: string): string
	local slug = string.gsub(name, "^omp%-ws%-", "")
	slug = string.gsub(slug, "%-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]$", "")
	return if slug == "" then name else slug
end

-- The random suffix tail, for telling same-task workspaces apart.
local function tail_of(name: string): string
	return string.match(name, "(%x%x%x%x)$") or ""
end

local function basename(path: string): string
	return string.gsub(path, "/+$", ""):match("[^/]+$") or path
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

-- Reads every registry row. Local reads of small files: cheap enough to stay
-- synchronous inside the 2-second host budget.
local function load_rows(): ({ Ws }?, string?)
	local dir = registry_dir()
	if not tern.fs.exists(dir) then
		return {}, nil
	end
	local ok, entries = pcall(tern.fs.list, dir)
	if not ok or type(entries) ~= "table" then
		return nil, "cannot list " .. dir
	end
	local rows: { Ws } = {}
	for _, entry in entries do
		if string.sub(entry, -5) == ".json" then
			local ok2, text = pcall(tern.fs.read, dir .. "/" .. entry, 64 * 1024)
			if ok2 and type(text) == "string" then
				local ok3, data = pcall(tern.json.decode, text)
				if ok3 and type(data) == "table" and type(data.name) == "string" then
					local pr = if type(data.pr) == "table" then data.pr else nil
					table.insert(rows, {
						key = data.name,
						task = task_of(data.name),
						branch = tostring(data.branch or ""),
						source = basename(tostring(data.source or "")),
						path = tostring(data.path or ""),
						url = if pr and type(pr.url) == "string" then pr.url else nil,
						pr = if pr then tonumber(pr.number) else nil,
						active = data.active == true,
						missing = not tern.fs.exists(tostring(data.path or "")),
						updated = epoch(tostring(data.updatedAt or "")) or 0,
					})
				end
			end
		end
	end
	-- Active workspaces first, then by heartbeat recency.
	table.sort(rows, function(a, b)
		if a.active ~= b.active then
			return a.active
		end
		return a.updated > b.updated
	end)
	-- Same-task rows are indistinguishable without their suffix tail.
	local counts: { [string]: number } = {}
	for _, ws in rows do
		counts[ws.task] = (counts[ws.task] or 0) + 1
	end
	for _, ws in rows do
		if (counts[ws.task] or 0) > 1 then
			ws.task = ws.task .. "·" .. tail_of(ws.key)
		end
	end
	return rows, nil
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
