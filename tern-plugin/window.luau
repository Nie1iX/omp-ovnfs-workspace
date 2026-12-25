--!strict
-- The window half: the palette command and key bind that open the workspace
-- panel, and the workspaces list mounted into the session sidebar
-- (sidebar.panel) next to the sessions' tabs.
--
-- The window half runs where the windows are, which may be a different
-- machine than the panes: rows come from the host half over host messages
-- (op "rows") so the list shows the registry of the host whose panes the
-- window is showing. The plugin must be installed on both for a remote
-- host.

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
local warned = false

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

local function apply_model(model: any)
	local out = model.rows or {}
	local by_key: { [string]: any } = {}
	for _, row in out do
		by_key[row.key] = row
	end
	sidebar_rows = by_key
	if sidebar_mounted then
		local ok = pcall(tern.ui.update, MOUNT_ID, model)
		if not ok then
			sidebar_mounted = false
		end
	end
	if not sidebar_mounted then
		local ok = pcall(tern.ui.mount, MOUNT_ID, {
			ui = "sidebar",
			slot = "sidebar.panel",
			model = model,
			event = on_sidebar_event,
			closed = function()
				sidebar_mounted = false
			end,
		})
		sidebar_mounted = ok
	end
end

local function refresh_sidebar(cx: WindowCx?)
	if not cx or not cx.hosts then
		return
	end
	cx.hosts:send(nil, { op = "rows" }, { timeout_ms = 5000 }):next(function(answer, err)
		if err then
			if not warned then
				warned = true
				tern.log.warn("workspace sidebar: host rows failed: " .. tostring(err))
			end
			return
		end
		if type(answer) == "table" and type(answer.rows) == "table" then
			apply_model(answer)
		end
	end)
end

local function sidebar_poll()
	if sidebar_timer then
		sidebar_timer:cancel()
		sidebar_timer = nil
	end
	sidebar_timer = tern.timer(SIDEBAR_POLL_MS, function(cx: WindowCx?)
		sidebar_timer = nil
		refresh_sidebar(cx)
		sidebar_poll()
	end)
end

apply_model({ heading = "Workspaces", rows = {}, empty = "Loading workspaces…" })

tern.on("window_start", function(cx: WindowCx)
	refresh_sidebar(cx)
	sidebar_poll()
end)
