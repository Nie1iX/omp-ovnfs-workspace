--!strict
-- The window half: the palette command and key bind that open the workspace
-- panel as a tab of the current host.

local KIND = "omp-workspaces.panel"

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
