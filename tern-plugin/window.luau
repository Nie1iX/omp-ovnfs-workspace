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

local function expand(cx: WindowCx)
	local over = cx.session:focused()
	local tab = if over then cx.session:tab_of(over) else nil
	local layout = if tab then cx.session:layout(tab) else nil
	if not over or not layout then
		cx:toast("warning", "No pane to show workspaces over")
		return
	end
	for _, float in layout.floats do
		local pane = cx.session:pane(float.pane)
		if pane and pane.block == KIND then
			cx.layout:focus(float.pane)
			return
		end
		if float.pane == over then
			over = float.over
		end
	end
	local pane = cx:new_block(KIND, nil, "beside", { target = over, focus = false })
	if not pane then
		cx:toast("error", "OMP Workspaces is not loaded on this host")
		return
	end
	local floated, err = cx.layout:float(pane, over, "tr", { focus = true, size = { 0.55, 0.55 } })
	if not floated then
		cx.layout:close(pane)
		cx:toast("error", "Could not float OMP Workspaces", err)
		return
	end
	cx.layout:focus(pane)
end

tern.command({
	id = "dismiss-preview",
	title = "Dismiss workspace preview",
	block = KIND,
	run = function(cx: WindowCx)
		local pane = cx.session:focused()
		local info = if pane then cx.session:pane(pane) else nil
		if pane and info and info.floating then
			cx.layout:close(pane)
		end
	end,
})

tern.bind("escape", "plugin.omp-workspaces.dismiss-preview")

local function go_to_owner(cx: WindowCx, key: string)
	local host = cx.hosts:current()
	cx.hosts:send(host.id, { op = "workspace-owner", key = key }):next(function(answer, err, cx)
		if not cx then
			return
		end
		local current = cx.hosts:current()
		if current.id ~= host.id then
			return
		end
		if err then
			cx:toast("error", "Could not find the owning OMP session", err)
			return
		end
		if type(answer) == "table" and type(answer.owner) == "string" then
			local suffix = "_" .. answer.owner .. ".jsonl"
			for _, agent in cx.agents:list() do
				local file = agent.omp_session_file
				if agent.state ~= "exited" and file and table.find(current.panes, agent.pane) and
					(file:sub(-#suffix) == suffix or file:match("[^/\\]+$") == answer.owner .. ".jsonl") then
					local pane = cx.session:pane(agent.pane)
					if pane and pane.parked then
						cx.layout:unpark(agent.pane)
					else
						cx.layout:focus(agent.pane)
					end
					return
				end
			end
		end
		cx:toast("info", "The owning OMP session is not open in this window")
	end)
end

local SWEEP_TIMEOUT = { timeout_ms = 130000 }

local function sweep(cx: WindowCx)
	local host = cx.hosts:current()
	cx.hosts:send(host.id, { op = "sweep" }, SWEEP_TIMEOUT):next(function(reply, err, cx)
		if not cx then
			return
		end
		if err or not reply or reply.error or reply.blocked then
			cx:toast("error", "Workspace sweep unavailable", err or (reply and (reply.error or reply.blocked)))
			return
		end
		local names = reply.eligible
		if #names == 0 then
			cx:toast("info", "No orphaned workspace entries to remove", host.name)
			return
		end
		local count = #names
		local noun = if count == 1 then "entry" else "entries"
		cx:pick({
			placeholder = "Remove orphaned workspace records on " .. host.name .. "?",
			items = {
				{ label = "Cancel" },
				{ label = "Remove " .. count .. " registry " .. noun, detail = table.concat(names, ", "), confirmed = true },
			},
		}):next(function(item, _err, cx)
			if not cx or not item or not item.confirmed then
				return
			end
			cx.hosts:send(host.id, { op = "sweep", names = names }, SWEEP_TIMEOUT):next(function(result, err, cx)
				if not cx then
					return
				end
				if err or not result or result.error or result.blocked then
					cx:toast("error", "Workspace sweep unavailable", err or (result and (result.error or result.blocked)))
					return
				end
				cx:toast("info", #result.removed .. "/" .. count .. " orphaned records removed", host.name .. " · no checkouts removed")
			end)
		end)
	end)
end

tern.route.link(function(link, cx)
	local route = string.match(link.url, "^tern%-omp%-workspaces:(.+)$")
	if route == "expand" then
		expand(cx)
	elseif route == "sweep" then
		sweep(cx)
	elseif route then
		local key = string.match(route, "^session/(omp%-ws%-[a-z0-9%-]+)$")
		if not key then
			return nil
		end
		go_to_owner(cx, key)
	else
		return nil
	end
	return { handled = true }
end)
