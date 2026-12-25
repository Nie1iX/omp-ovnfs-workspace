--!nonstrict
-- The sidebar bundle: OMP workspaces mounted into the session sidebar
-- (sidebar.panel) by the window half. The window supplies the model from
-- the shared registry and hears the events (a row click opens its PR or
-- copies its path, the heading opens the full panel).

local seen = {}

local function update(ui, model)
	local rows = model.rows or {}
	local present = {}
	for _, row in rows do
		local k = "row:" .. row.key
		present[row.key] = true
		if not seen[row.key] then
			ui.el(k, "list", "button")
			ui.bind(k, "click")
			ui.el(k .. ":task", k, "span")
			ui.classes(k .. ":task", "omp-ws-task")
			ui.el(k .. ":sub", k, "span")
			ui.classes(k .. ":sub", "omp-ws-sub")
		end
		ui.classes(k, "omp-ws-row " .. (row.state or "paused"))
		ui.attr(k, "title", row.title or "")
		ui.text(k .. ":task", row.task or "")
		ui.text(k .. ":sub", row.sub or "")
		seen[row.key] = true
	end
	for key in seen do
		if not present[key] then
			ui.remove("row:" .. key)
			seen[key] = nil
		end
	end
	ui.text("head", model.heading or "Workspaces")
	ui.text("empty", model.empty or "")
	ui.classes("empty", if (model.empty or "") ~= "" then "omp-ws-empty shown" else "omp-ws-empty")
end

return {
	mount = function(ui, model)
		ui.el("root", "", "section")
		ui.classes("root", "omp-ws-side")
		ui.el("head", "root", "button")
		ui.classes("head", "omp-ws-head")
		ui.bind("head", "click")
		ui.el("list", "root", "div")
		ui.classes("list", "omp-ws-list")
		ui.el("empty", "root", "div")
		ui.classes("empty", "omp-ws-empty")
		update(ui, model)
	end,
	update = update,
}
