--!strict
-- The window half: a palette command and a key bind that open the workspace
-- panel, or focus the one already open in this window.

local KIND = "omp-workspaces.panel"

local function open_panel(cx: WindowCx)
	-- One panel per window is enough.
	for _, pane in cx.session:panes() do
		if string.sub(pane.title, 1, #"OMP Workspaces") == "OMP Workspaces" then
			cx.layout:focus(pane.pane)
			return
		end
	end
	if cx:new_block(KIND, nil, "beside") == nil then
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
