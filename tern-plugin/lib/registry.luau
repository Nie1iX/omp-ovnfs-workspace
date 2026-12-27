--!nonstrict
-- Shared reading of the OMP workspace registry at
-- ~/.omp/agent/ovnfs-workspaces, used by the panel block (host half) and
-- the widget bar widget (window half). The registry is written atomically
-- by the omp-ovnfs-workspace OMP extension: one <name>.json per workspace,
-- heartbeat-updated on every agent turn. A stale heartbeat means the owner
-- session is idle or gone — it is never evidence that deleting the
-- checkout is safe.

local registry = {}

function registry.dir(): string
	return (tern.getenv("HOME") or "") .. "/.omp/agent/ovnfs-workspaces"
end

-- Seconds since the epoch of an ISO 8601 UTC time (2026-12-25T08:15:28.966Z),
-- by the days-from-civil algorithm: os.time with a table reads local time.
function registry.epoch(iso: string): number?
	local y, m, d, hh, mm, ss = string.match(iso, "^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
	if not (y and m and d and hh and mm and ss) then
		return nil
	end
	local year, month, day = tonumber(y), tonumber(m), tonumber(d)
	if month <= 2 then
		year -= 1
	end
	local era = year // 400
	local yoe = year - era * 400
	local doy = (153 * (if month > 2 then month - 3 else month + 9) + 2) // 5 + day - 1
	local doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
	local days = era * 146097 + doe - 719468
	return days * 86400 + tonumber(hh) * 3600 + tonumber(mm) * 60 + tonumber(ss)
end

-- How long ago t was, compactly: 12m, 5h, 3d.
function registry.age(t: number): string
	local s = math.max(0, os.time() - t)
	if s < 3600 then
		return math.max(1, s // 60) .. "m"
	elseif s < 86400 then
		return s // 3600 .. "h"
	end
	return s // 86400 .. "d"
end

-- The task slug: strip the omp-ws- prefix and the random suffix.
function registry.task_of(name: string): string
	local slug = string.gsub(name, "^omp%-ws%-", "")
	slug = string.gsub(slug, "%-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]$", "")
	return if slug == "" then name else slug
end

-- The random suffix tail, for telling same-task workspaces apart.
function registry.tail_of(name: string): string
	return string.match(name, "(%x%x%x%x)$") or ""
end

function registry.basename(path: string): string
	return string.gsub(path, "/+$", ""):match("[^/]+$") or path
end

-- Reads every registry row, active first then by heartbeat recency, with
-- same-task rows disambiguated by their suffix tail. Local reads of small
-- files: cheap enough to stay synchronous in either half's budget.
function registry.load_rows()
	local dir = registry.dir()
	if not tern.fs.exists(dir) then
		return {}, nil
	end
	local ok, entries = pcall(tern.fs.list, dir)
	if not ok or type(entries) ~= "table" then
		return nil, "cannot list " .. dir
	end
	local rows = {}
	for _, entry in entries do
		if string.sub(entry, -5) == ".json" then
			local ok2, text = pcall(tern.fs.read, dir .. "/" .. entry, 64 * 1024)
			if ok2 and type(text) == "string" then
				local ok3, data = pcall(tern.json.decode, text)
				if ok3 and type(data) == "table" and type(data.name) == "string" then
					local pr = if type(data.pr) == "table" then data.pr else nil
					table.insert(rows, {
						key = data.name,
						owner = if type(data.owner) == "string" and data.owner ~= "" then data.owner else nil,
						task = registry.task_of(data.name),
						branch = tostring(data.branch or ""),
						source = registry.basename(tostring(data.source or "")),
						path = tostring(data.path or ""),
						url = if pr and type(pr.url) == "string" then pr.url else nil,
						pr = if pr then tonumber(pr.number) else nil,
						active = data.active == true,
						missing = not tern.fs.exists(tostring(data.path or "")),
						updated = registry.epoch(tostring(data.updatedAt or "")) or 0,
					})
				end
			end
		end
	end
	table.sort(rows, function(a, b)
		if a.active ~= b.active then
			return a.active
		end
		return a.updated > b.updated
	end)
	local counts = {}
	for _, ws in rows do
		counts[ws.task] = (counts[ws.task] or 0) + 1
	end
	for _, ws in rows do
		if (counts[ws.task] or 0) > 1 then
			ws.task = ws.task .. "·" .. registry.tail_of(ws.key)
		end
	end
	return rows, nil
end

return registry
