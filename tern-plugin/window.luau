--!strict
-- The window half: the palette command and key bind that open the workspace
-- panel, and the workspaces list mounted into the session sidebar
-- (sidebar.panel) next to the sessions' tabs.

local registry = require("./lib/registry")

local KIND = "omp-workspaces.panel"
local MOUNT_ID = "sidebar"
local SIDEBAR_POLL_MS = 5000

local function open_panel(cx: WindowCx)
	-- One panel per window is enough: focus the tab that already holds it.
	for _, pane in cx.session:panes() do
		if string.sub(pane.title, 1, #"OMP Workspaces") == "OMP Workspaces" then
			cx.layout:focus(pane.pane)
			return
		end
	end
	-- A tab of its own: the panel lives in the session's tab list (the rail
	-- sidebar) instead of taking half of the current split.
	if cx:new_block(KIND, nil, "tab") == nil then
		cx:toast("error", "OMP Workspaces is not loaded on this host", "Install the plugin where your panes run.")
	end
end

tern.command({
	id = "open",
	title = "Open OMP workspaces",
	icon = "box",
	run = open_panel,
})

tern.bind("alt+shift+cmd+w", "plugin.omp-workspaces.open")

-- ---- the sidebar list ----------------------------------------------------

local sidebar_rows: { [string]: any } = {}
local sidebar_timer: any = nil
local sidebar_mounted = false

local function state_of(ws: any): string
	if ws.missing then
		return "missing"
	elseif ws.active then
		return "active"
	end
	return "paused"
end

local function build_model()
	local rows, problem = registry.load_rows()
	local out: { any } = {}
	local by_key: { [string]: any } = {}
	local active, missing = 0, 0
	for _, ws in rows do
		local st = state_of(ws)
		if st == "missing" then
			missing += 1
		elseif st == "active" then
			active += 1
		end
		local parts = { ws.source }
		if ws.pr then
			table.insert(parts, "#" .. ws.pr)
		end
		table.insert(parts, registry.age(ws.updated))
		local row = {
			key = ws.key,
			task = ws.task,
			state = st,
			sub = table.concat(parts, " · "),
			title = ws.path,
			url = ws.url or "",
			path = ws.path,
		}
		table.insert(out, row)
		by_key[ws.key] = row
	end
	local heading = "Workspaces · " .. active .. "/" .. #rows .. " active"
	if missing > 0 then
		heading = heading .. " · " .. missing .. " missing"
	end
	return {
		heading = heading,
		rows = out,
		empty = if #rows == 0 then (problem or "No OMP workspaces registered yet") else "",
	}, by_key
end

local function on_sidebar_event(ev: any, cx: WindowCx)
	if ev.ev ~= "click" then
		return
	end
	if ev.key == "head" then
		open_panel(cx)
		return
	end
	local key = string.match(ev.key, "^row:(.+)$")
	local row = key and sidebar_rows[key]
	if not row then
		return
	end
	if row.url ~= "" then
		cx:open(row.url)
	elseif row.path ~= "" then
		cx:copy(row.path)
	end
end

local function refresh_sidebar()
	local model, by_key = build_model()
	sidebar_rows = by_key
	if sidebar_mounted then
		local ok, err = pcall(tern.ui.update, MOUNT_ID, model)
		if not ok then
			sidebar_mounted = false
			tern.log.warn("workspace sidebar update failed: " .. tostring(err))
		end
	end
	if not sidebar_mounted then
		local ok, err = pcall(tern.ui.mount, MOUNT_ID, {
			ui = "sidebar",
			slot = "sidebar.panel",
			model = model,
			event = on_sidebar_event,
			closed = function()
				sidebar_mounted = false
			end,
		})
		if ok then
			sidebar_mounted = true
		else
			tern.log.warn("workspace sidebar mount failed: " .. tostring(err))
		end
	end
end

refresh_sidebar()

local function sidebar_poll()
	if sidebar_timer then
		sidebar_timer:cancel()
		sidebar_timer = nil
	end
	sidebar_timer = tern.timer(SIDEBAR_POLL_MS, function()
		sidebar_timer = nil
		refresh_sidebar()
		sidebar_poll()
	end)
end

sidebar_poll()
