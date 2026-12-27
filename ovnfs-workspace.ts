import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { homedir, hostname } from "node:os";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, Settings, ToolSession } from "@oh-my-pi/pi-coding-agent";
// Host-internal APIs for selective commit, per-root LSP shutdown, and raw TUI output.
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { shutdownStaleClients } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";

// Bump on rollout; a running session must report the code it loaded, not the current Git HEAD.
const EXTENSION_VERSION = "0.1.0";
const ENTRY = "ovnfs-workspace/v1";
const CONFIG_TIMEOUT = 15_000;
const ALL_TIMEOUT = 120_000;
const DIRECT: Readonly<Record<string, true>> = { workspace_start: true, workspace_resume: true, workspace_exit: true, workspace_finish: true, workspace_commit: true, workspace_pr: true, workspace_list: true, workspace_sweep: true };
const UNSCOPED: Readonly<Record<string, true>> = { ast_edit: true, ast_grep: true, debug: true, eval: true, find: true, task: true };
const READ_OPENABLE: Readonly<Record<string, true>> = { ast_grep: true, find: true };
const URI = /^[a-z][a-z0-9+.-]*:\/\//i;
const EDIT_HEADER = new RegExp("^(@@\\u200b?:open |\\*\\*\\* (?:Update File|Add File|Delete File|Move to): )(.+)$");
const TASK = /^[a-z0-9][a-z0-9-]{0,47}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;

type Checkout = { name: string; path: string; source: string; created: string };
type WorkspacePr = { number: number; url: string };
type Workspace = Checkout & {
	owner: string;
	origin: string;
	branch: string;
	base: string;
	sourceBranch: string;
	sourceTip: string;
	active: boolean;
	pr?: WorkspacePr;
};
type RegistryRow = Workspace & { version: 1; updatedAt: string; extensionVersion?: string };
type RegistryEntry = { row: RegistryRow; contents: string };
type Finish = "check" | "keep-branch" | "land" | "discard";
type UnscopedPolicy = "strict" | "read-open" | "open";
type Args = Record<string, unknown>;
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const block = (reason: string) => ({ block: true, reason });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const errCode = (error: unknown) => error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function within(root: string, file: string) {
	const rel = relative(root, file);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Do not collapse `..` before resolving symlinks. For a new file, verify its existing parent.
async function physical(target: string): Promise<string> {
	try {
		return await realpath(target);
	} catch (error) {
		if (errCode(error) !== "ENOENT") throw error;
		if (await lstat(target).catch(err => {
			if (errCode(err) !== "ENOENT") throw err;
			return undefined;
		})) throw new Error(`Unresolved symlink: ${target}`);
		const parent = dirname(target);
		return join(await physical(parent), basename(target));
	}
}

function anchored(path: string, cwd: string) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return `${homedir()}/${path.slice(2)}`;
	return isAbsolute(path) || URI.test(path) ? path : `${cwd}/${path}`;
}

// Same conservative list shape as the read tool: semicolons inside quotes or
// selector/query brackets do not separate entries.
function splitPathList(text: string) {
	const parts: string[] = [];
	let quoted = false;
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === "\\") i++;
			else if (ch === '"') quoted = false;
		} else if (ch === '"') quoted = true;
		else if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
		else if (ch === ";" && depth === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(text.slice(start).trim());
	return parts.filter(part => part.length > 0);
}

function anchorPathList(path: string, cwd: string) {
	return splitPathList(path).map(part => {
		const excluded = part.startsWith("!");
		const body = excluded ? part.slice(1).trim() : part;
		return `${excluded ? "!" : ""}${anchored(body || ".", cwd)}`;
	}).join(";");
}

function same(a: Checkout, b: Checkout) {
	return a.name === b.name && a.path === b.path && a.source === b.source && a.created === b.created;
}

function savedWorkspace(value: unknown): value is Workspace {
	if (!value || typeof value !== "object") return false;
	const w = value as Workspace;
	return typeof w.active === "boolean" && typeof w.owner === "string" && typeof w.created === "string" &&
		[w.path, w.source, w.origin].every(p => typeof p === "string" && isAbsolute(p)) &&
		typeof w.name === "string" && /^omp-ws-[a-z0-9-]+$/.test(w.name) && w.branch === `ws/${w.name.slice(7)}` &&
		typeof w.sourceBranch === "string" && COMMIT.test(w.base) && COMMIT.test(w.sourceTip);
}

// One /proc scan can serve several checkout roots: for each process, resolve
// cwd and fds once, then match against every root.
async function scanCheckoutUsers(roots: string[]): Promise<Map<string, string[]>> {
	if (process.platform !== "linux") throw new Error("Cannot verify checkout users on this platform; checkout retained.");
	const users = new Map<string, string[]>(roots.map(root => [root, []]));
	const gone = (error: unknown) => ["ENOENT", "ESRCH"].includes(errCode(error) ?? "");
	// Returns true when the path belongs to one of the roots (first match wins).
	const mark = (pid: string, path: string) => {
		if (!isAbsolute(path)) return false;
		const clean = path.replace(/ \(deleted\)$/, "");
		for (const root of roots) {
			if (within(root, clean)) {
				users.get(root)!.push(pid);
				return true;
			}
		}
		return false;
	};
	for (const pid of await readdir("/proc")) {
		if (!/^\d+$/.test(pid)) continue;
		const proc = `/proc/${pid}`;
		try {
			const mine = (await stat(proc)).uid === process.getuid?.();
			const link = async (target: string) => readlink(target).catch(error => {
				// Some same-uid system processes (notably systemd --user) are not dumpable,
				// so even their owner cannot resolve cwd/fd links. They are outside the
				// task-process tree; an inaccessible link is unknown rather than evidence.
				if (gone(error) || ["EACCES", "EPERM"].includes(errCode(error) ?? "")) return "";
				throw error;
			});
			if (mark(pid, await link(`${proc}/cwd`))) continue;
			if (!mine) continue;
			const fds = await readdir(`${proc}/fd`).catch(error => {
				if (gone(error) || ["EACCES", "EPERM"].includes(errCode(error) ?? "")) return [];
				throw error;
			});
			for (const fd of fds) {
				if (mark(pid, await link(`${proc}/fd/${fd}`))) break;
			}
		} catch (error) {
			if (!gone(error)) throw new Error(`Cannot inspect process ${pid}; checkout retained: ${message(error)}`);
		}
	}
	return users;
}

async function checkoutUsers(root: string): Promise<string[]> {
	return (await scanCheckoutUsers([root])).get(root) ?? [];
}

export default function ovnfsWorkspace(omp: ExtensionAPI) {
	const { Type } = omp.typebox;
	// Native scoped execution (post-19.8.14 host): tools and the approval gate
	// execute against the checkout themselves, so the interception below shrinks
	// to protection only. On 19.8.14 the method is absent and the extension
	// keeps doing the scoping by rewriting inputs, exactly as before.
	type ScopingCtx = ExtensionContext & { setExecutionRoot?: (root: string | null) => Promise<string | null> };
	const scoping = (ctx: ExtensionContext): boolean => typeof (ctx as ScopingCtx).setExecutionRoot === "function";
	async function scopeTo(ctx: ExtensionContext, root: string | null): Promise<void> {
		await (ctx as ScopingCtx).setExecutionRoot!(root);
	}
	const scoped = (ctx: ExtensionContext): boolean => scoping(ctx) && ctx.sessionManager.getExecutionRoot() !== null;
	// The session anchor regardless of scoping: ctx.cwd becomes the execution cwd while scoped.
	const anchorOf = (ctx: ExtensionContext): string => ctx.sessionManager.getCwd();
	const policyFile = `${homedir()}/.omp/agent/ovnfs-workspace.json`;
	// Cross-session workspace registry: one small versioned JSON per workspace,
	// atomic tmp+rename. This is the visibility/truth source for /workspace-list
	// and external consumers (Tern panels); the session journal stays authoritative
	// for re-entering the owning session's own workspace.
	const registryDir = `${homedir()}/.omp/agent/ovnfs-workspaces`;
	const registryFile = (name: string) => join(registryDir, `${name}.json`);
	let workspace: Workspace | undefined;
	let announcedTernCheckout: string | undefined;
	let origin: { cwd: string; root: string | null; protected: boolean } | undefined;
	let mainWrites: "off" | "once" | "on" = "off";
	let unscopedPolicy: UnscopedPolicy | undefined;
	type ScopedLsp = InstanceType<typeof omp.pi.LspTool>;
	let lsp: { cwd: string; tool: ScopedLsp } | undefined;
	let verified: Promise<void> | undefined;
	let commitState: { ctx: ExtensionContext; cwd: string; settings: Settings } | undefined;
	let currentDraft: string | undefined;
	const commitSession = {
		get cwd() { return commitState?.cwd ?? ""; },
		get settings() { return commitState?.settings as Settings; },
		getArtifactsDir: () => commitState?.ctx.sessionManager.getArtifactsDir() ?? null,
		getAgentId: () => commitState?.ctx.agent.id ?? "Main",
		getSessionFile: () => commitState?.ctx.sessionManager.getSessionFile(),
		getSessionId: () => commitState?.ctx.sessionManager.getSessionId() ?? "",
	} as unknown as ToolSession;
	const commitPrelude = createCommitPrelude(commitSession);

	async function run(command: string, args: string[], cwd: string, signal?: AbortSignal, timeout = CONFIG_TIMEOUT) {
		const r = await omp.exec(command, args, { cwd, signal, timeout });
		if (r.code !== 0) throw new Error(`${command} ${args[0]}: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
		return r.stdout;
	}
	const git = (cwd: string, args: string[], signal?: AbortSignal) => run("git", args, cwd, signal);
	async function inventory(cwd: string, signal?: AbortSignal): Promise<Checkout[]> {
		const result = JSON.parse(await run("ovnfs", ["--json", "ls"], cwd, signal));
		if (result.checkouts === null) return [];
		if (!Array.isArray(result.checkouts) || result.checkouts.some((item: Checkout | null) =>
			!item || [item.name, item.path, item.source, item.created].some(value => typeof value !== "string" || !value))) {
			throw new Error("Unexpected ovnfs inventory reply.");
		}
		return result.checkouts;
	}

	async function originFor(cwd: string) {
		if (origin?.cwd === cwd) return origin;
		const result = await omp.exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { cwd, timeout: CONFIG_TIMEOUT });
		if (result.code !== 0) {
			if (!result.stderr.includes("not a git repository")) throw new Error(result.stderr.trim() || "Cannot identify the Git checkout.");
			return origin = { cwd, root: null, protected: false };
		}
		const [root, gitDir, commonDir] = result.stdout.trimEnd().split("\n");
		const physicalRoot = await realpath(root);
		// An existing linked worktree or ovnfs checkout is already isolated; don't require a second one.
		const checkouts = gitDir === commonDir ? await inventory(cwd).catch(() => []) : [];
		return origin = { cwd, root: physicalRoot, protected: gitDir === commonDir && !checkouts.some(w => w.path === physicalRoot) };
	}

	async function readUnscopedPolicy(): Promise<UnscopedPolicy> {
		if (unscopedPolicy) return unscopedPolicy;
		try {
			const parsed: unknown = JSON.parse(await readFile(policyFile, "utf8"));
			if (parsed && typeof parsed === "object" && "unscoped" in parsed) {
				const value = parsed.unscoped;
				if (value === "strict" || value === "read-open" || value === "open") return unscopedPolicy = value;
			}
		} catch (error) {
			if (errCode(error) !== "ENOENT") throw error;
		}
		return unscopedPolicy = "strict";
	}

	async function writeUnscopedPolicy(mode: UnscopedPolicy) {
		await mkdir(dirname(policyFile), { recursive: true });
		const temporary = `${policyFile}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify({ unscoped: mode }, null, 2)}\n`);
		await rename(temporary, policyFile);
		unscopedPolicy = mode;
	}

	function writeRegistry(w: Workspace) {
		mkdirSync(registryDir, { recursive: true });
		const file = registryFile(w.name);
		const temporary = `${file}.${process.pid}.tmp`;
		const row: RegistryRow = { version: 1, ...w, updatedAt: new Date().toISOString(), extensionVersion: EXTENSION_VERSION };
		writeFileSync(temporary, `${JSON.stringify(row, null, 2)}\n`);
		renameSync(temporary, file);
	}

	function removeRegistry(name: string) {
		try {
			rmSync(registryFile(name), { force: true });
		} catch {
			// A missing registry directory is not a lifecycle failure.
		}
	}

	function readRegistry(): RegistryEntry[] {
		let files;
		try {
			files = readdirSync(registryDir, { withFileTypes: true });
		} catch (error) {
			if (errCode(error) === "ENOENT") return [];
			throw error;
		}
		const entries: RegistryEntry[] = [];
		for (const file of files) {
			if (!file.isFile() || !file.name.endsWith(".json")) continue;
			try {
				const contents = readFileSync(join(registryDir, file.name), "utf8");
				const row = JSON.parse(contents) as RegistryRow;
				if (savedWorkspace(row) && row.version === 1 && row.owner && file.name === `${row.name}.json`) entries.push({ row, contents });
			} catch {
				// An unreadable, malformed or foreign record is never eligible for cleanup.
			}
		}
		return entries;
	}

	function status(ctx: ExtensionContext) {
		ctx.ui.setStatus(ENTRY, workspace?.active ? "in workspace" : undefined);
	}

	function followsTern(ctx: ExtensionContext) {
		return ctx.agent.kind === "main" && ctx.mode === "tui" && ctx.hasUI &&
			process.stdout.isTTY && process.env.TERM_PROGRAM?.toLowerCase() === "tern";
	}

	function reportTernCheckout(ctx: ExtensionContext, checkout?: string) {
		if (checkout === announcedTernCheckout || !followsTern(ctx)) return;
		// OSC 7 changes Tern's pane directory, not the OMP session's anchor.
		const url = pathToFileURL(checkout ?? anchorOf(ctx));
		writeTerminalSequence(`\x1b]7;file://${hostname()}${url.pathname}\x07`);
		announcedTernCheckout = checkout;
	}

	function save(ctx: ExtensionContext, value: Workspace | undefined) {
		omp.appendEntry(ENTRY, { owner: ctx.sessionManager.getSessionId(), workspace: value ?? null });
		if (value?.name !== workspace?.name) currentDraft = undefined;
		const previous = workspace;
		workspace = value;
		if (value) writeRegistry(value);
		else if (previous) removeRegistry(previous.name);
		verified = undefined;
		if (!value?.active) lsp = undefined;
		status(ctx);
		reportTernCheckout(ctx, value?.active ? value.path : undefined);
	}

	function restore(_event: unknown, ctx: ExtensionContext) {
		workspace = undefined;
		origin = undefined;
		mainWrites = "off";
		lsp = undefined;
		verified = undefined;
		currentDraft = undefined;
		commitState = undefined;
		if (ctx.agent.kind !== "main") return;
		const owner = ctx.sessionManager.getSessionId();
		for (const entry of ctx.sessionManager.getEntries().slice().reverse()) {
			if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
			const data = entry.data as { owner?: string; workspace?: unknown } | undefined;
			if (!data || data.owner !== owner) continue;
			if (savedWorkspace(data.workspace) && data.workspace.owner === owner) workspace = data.workspace;
			break;
		}
		status(ctx);
		reportTernCheckout(ctx);
		const restored = workspace;
		const follow = restored?.active && followsTern(ctx);
		const native = scoping(ctx);
		if (!native && !follow) return;
		// Reconcile the journal-restored execution root with the restored workspace
		// state. The host already re-applied the header value when the directory is
		// enterable; re-setting it here is a no-op then, and the mismatch cases are
		// exactly the two that need repair: a workspace entered before the host
		// feature existed (root never set), and a cleared workspace whose root
		// outlived it (cannot happen through this extension, but cheap to heal).
		void (async () => {
			try {
				if (restored?.active) {
					const needsRoot = native && ctx.sessionManager.getExecutionRoot() === null;
					if (!needsRoot && !follow) return;
					const cwd = await activeDir(ctx);
					if (workspace !== restored) return;
					if (needsRoot) await scopeTo(ctx, cwd);
					if (follow && workspace === restored) reportTernCheckout(ctx, restored.path);
				} else if (native && ctx.sessionManager.getExecutionRoot() !== null) {
					await scopeTo(ctx, null);
				}
			} catch (error) {
				// A dropped root (checkout removed while away) degrades to the
				// pre-feature behavior: interception keeps protecting both sides.
				ctx.ui.notify(`Workspace scope not restored: ${message(error)}. Tools run unscoped but intercepted.`, "warning");
			}
		})();
	}
	omp.on("session_start", restore);
	omp.on("session_switch", restore);
	omp.on("session_branch", restore);
	omp.on("session_shutdown", (_event, ctx) => reportTernCheckout(ctx));
	omp.on("turn_start", () => {
		verified = undefined;
		// Registry heartbeat: updatedAt distinguishes a live paused workspace from
		// stale metadata left by a dead session. Consumers must treat staleness as
		// unknown, never as permission to delete.
		if (workspace) writeRegistry(workspace);
	});

	function current(ctx: ExtensionContext) {
		if (!workspace || workspace.owner !== ctx.sessionManager.getSessionId()) throw new Error("This session has no owned workspace.");
		// Anchor, not ctx.cwd: while natively scoped ctx.cwd IS the checkout.
		if (anchorOf(ctx) !== workspace.origin) throw new Error(`Return to the workspace's original OMP directory first: ${workspace.origin}`);
		return workspace;
	}

	async function matchCheckout(w: Workspace, signal?: AbortSignal) {
		if (!(await inventory(w.source, signal)).some(row => same(w, row)) || await realpath(w.path) !== w.path) {
			throw new Error(`Checkout missing or identity changed: ${w.path}. Nothing was removed. If it was removed externally, call workspace_finish with action keep-branch to clear the stale state.`);
		}
	}

	async function activeDir(ctx: ExtensionContext) {
		const w = current(ctx);
		if (!w.active) throw new Error("Workspace is paused; call workspace_resume to re-enter it.");
		await (verified ??= matchCheckout(w));
		const subdir = relative(w.source, await realpath(w.origin));
		const cwd = subdir ? `${w.path}/${subdir}` : w.path;
		if (!within(w.path, cwd) || await realpath(cwd) !== cwd) throw new Error(`Workspace directory unavailable: ${cwd}`);
		return cwd;
	}

	function single(ctx: ExtensionContext) {
		const call = (ctx as ExtensionToolContext).toolContext?.toolCall;
		if (ctx.agent.kind !== "main" || call?.total !== 1) throw new Error("Call workspace tools alone in a main-agent tool batch.");
	}

	function entered(w: Workspace) {
		return text(`Workspace active: ${w.path} (${w.branch}). From the next tool batch, use relative file paths and bash as usual; use workspace_lsp for navigation and diagnostics, and workspace_commit for OMP selective commits. Verify before publishing; use workspace_pr to push and open the PR without leaving the workspace, and workspace_finish only at a terminal state. Do not write to ${w.source}.`);
	}

	async function resolveOriginDefault(source: string, signal?: AbortSignal): Promise<string> {
		const symref = await omp.exec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: source, signal, timeout: CONFIG_TIMEOUT });
		if (symref.code === 0 && symref.stdout.trim()) return symref.stdout.trim();
		for (const candidate of ["origin/main", "origin/master"]) {
			const check = await omp.exec("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], { cwd: source, signal, timeout: CONFIG_TIMEOUT });
			if (check.code === 0 && check.stdout.trim()) return candidate;
		}
		throw new Error("Cannot resolve the origin default branch (origin/HEAD, origin/main, origin/master all missing). Pass an explicit base revision.");
	}

	function validateTake(entry: unknown): string {
		if (typeof entry !== "string" || !entry.trim()) throw new Error("take entries must be non-empty repository-relative paths.");
		const normalized = entry.trim().replace(/^\.\//, "").replace(/\/+$/, "");
		if (isAbsolute(normalized) || normalized.split("/").includes("..") || normalized.includes("\0")) {
			throw new Error(`Unsafe take path: ${entry}`);
		}
		return normalized;
	}

	omp.registerTool({
		name: "workspace_start", label: "Start workspace", description: "Before the first project edit: create and enter a new task's ovnfs checkout without moving this OMP session. Call alone. To re-enter an existing checkout, use workspace_resume instead.",
		parameters: Type.Object({
			task: Type.String({ pattern: TASK.source }),
			base: Type.Optional(Type.String({ description: "Start baseline: 'current' (default, exact source state incl. uncommitted work), 'origin' (fetch origin and branch from its default branch tip — clean MR base), or any explicit revision." })),
			take: Type.Optional(Type.Array(Type.String(), { description: "Repository-relative paths to carry from the working tree into a rev-based checkout (ovnfs --take). Rarely needed: cache/local paths already follow their rules." })),
		}), approval: "write", loadMode: "essential",
		async execute(_id, args, signal, _update, ctx) {
			single(ctx);
			if (workspace) throw new Error("This session already owns a workspace. Use workspace_resume to re-enter it or workspace_finish before starting a new task.");
			if (!args.task || !TASK.test(args.task)) throw new Error("Provide a lowercase task slug (letters, digits, hyphens; up to 48 characters).");
			const { root: source, protected: primary } = await originFor(anchorOf(ctx));
			if (!source || !primary) throw new Error("Start from the primary Git checkout; do not nest task checkouts.");
			const sourceBranch = (await git(source, ["branch", "--show-current"], signal)).trim();
			const sourceTip = (await git(source, ["rev-parse", "HEAD"], signal)).trim();
			const requested = typeof args.base === "string" ? args.base.trim() : "";
			if (requested.startsWith("-")) throw new Error("base must be 'current', 'origin', or a revision, not an option.");
			let rev: string | undefined;
			if (requested === "origin") {
				// A clean MR base must not silently fork a stale remote ref. Fetch is a
				// non-destructive remote-refs update of the source repository.
				await run("git", ["fetch", "origin"], source, signal, ALL_TIMEOUT);
				rev = await resolveOriginDefault(source, signal);
			} else if (requested && requested !== "current") {
				rev = requested;
			}
			let base = sourceTip;
			const revisionArgs: string[] = [];
			if (rev) {
				const resolved = await omp.exec("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd: source, signal, timeout: CONFIG_TIMEOUT });
				if (resolved.code !== 0 || !COMMIT.test(resolved.stdout.trim())) throw new Error(`Cannot resolve base revision: ${rev}`);
				base = resolved.stdout.trim();
				revisionArgs.push("--rev", rev);
				for (const entry of args.take ?? []) revisionArgs.push("--take", `.:${validateTake(entry)}`);
			} else if (args.take?.length) {
				throw new Error("take requires a rev-based start (base 'origin' or an explicit revision); with base 'current' the working tree is already the baseline.");
			}
			const slug = `${args.task}-${randomUUID().slice(0, 8)}`;
			const name = `omp-ws-${slug}`;
			const branch = `ws/${slug}`;
			// Do not interrupt allocation halfway through and lose the only record of the result.
			signal?.throwIfAborted();
			// Without --rev an ovnfs checkout baselines the source exactly as it is:
			// pre-existing uncommitted work is visible to the task but is not task dirt.
			// With --rev, untracked nonignored files disappear while cache/local rules still apply.
			const allocated = await run("ovnfs", ["new", "--name", name, ...revisionArgs, source], source, undefined, ALL_TIMEOUT);
			const path = await realpath(allocated.trim());
			const record = (await inventory(source)).find(row => row.name === name && row.path === path && row.source === source && row.created);
			if (!record) throw new Error(`ovnfs created ${path}, but its identity could not be verified. Checkout retained.`);
			const w = { ...record, owner: ctx.sessionManager.getSessionId(), origin: anchorOf(ctx), branch, base, sourceBranch, sourceTip, active: false };
			save(ctx, w);
			await git(path, ["switch", "-c", branch, base]);
			save(ctx, { ...w, active: true });
			if (scoping(ctx)) await scopeTo(ctx, await activeDir(ctx));
			return entered(workspace!);
		},
	});

	omp.registerTool({
		name: "workspace_resume", label: "Resume workspace", description: "Re-enter this session's existing workspace after workspace_exit. No arguments. Call alone. Does not create a checkout.",
		parameters: Type.Object({}), approval: "write", loadMode: "essential",
		async execute(_id, _args, signal, _update, ctx) {
			single(ctx);
			const w = current(ctx);
			try {
				await matchCheckout(w, signal);
			} catch (error) {
				if (await lstat(w.path).then(() => false, cause => errCode(cause) === "ENOENT")) throw new Error(`Checkout ${w.path} is gone; use workspace_finish with action keep-branch to clear the stale state.`);
				throw error;
			}
			if ((await git(w.path, ["branch", "--show-current"], signal)).trim() !== w.branch) throw new Error(`Expected ${w.branch} at ${w.path}; scope unchanged.`);
			if (!w.active) save(ctx, { ...w, active: true });
			if (scoping(ctx)) await scopeTo(ctx, await activeDir(ctx));
			return entered(w);
		},
	});

	omp.registerTool({
		name: "workspace_exit", label: "Pause workspace", description: "Return tool routing to the source directory without deleting the checkout. Call alone; workspace_resume re-enters it.",
		parameters: Type.Object({}), approval: "read", loadMode: "essential",
		async execute(_id, _args, _signal, _update, ctx) {
			single(ctx);
			const w = current(ctx);
			if (scoping(ctx)) await scopeTo(ctx, null);
			save(ctx, { ...w, active: false });
			return text(`Workspace paused, kept at ${w.path}. Use workspace_resume to re-enter it. Source file edits still require /workspace-main.`);
		},
	});

	// Task-state inspection shared by finish and workspace_pr. A path is at-risk
	// dirt only when ALL of these hold:
	//   1. it appears in the ovnfs baseline diff — proving the checkout side
	//      diverges from what the source itself had at creation (frozen baseline
	//      copies can never be unique: the source produced them);
	//   2. git status shows it — clean status means worktree == index == HEAD,
	//      so the content is committed and cannot be unique either;
	//   3. its checkout content differs from the current source content — content
	//      identical to the source lives in the source and is not lost on removal.
	// This keeps finish conservative exactly for agent-written uncommitted work
	// while tolerating the user's own uncommitted baseline drift in the primary
	// checkout (including further edits in the source mid-task).
	async function inspectTask(w: Workspace, signal?: AbortSignal) {
		const head = (await git(w.path, ["rev-parse", "HEAD"], signal)).trim();
		const status = await git(w.path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], signal);
		const diff = JSON.parse(await run("ovnfs", ["--json", "diff", w.name], w.source, signal, ALL_TIMEOUT));
		if (!Array.isArray(diff.changes)) throw new Error("Cannot verify ovnfs diff; checkout retained.");
		const committed = new Set((await git(w.path, ["diff", "--name-only", "--no-renames", "-z", w.base, head, "--"], signal)).split("\0"));
		const statusZ = await git(w.path, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"], signal);
		const statusPaths = new Set(
			statusZ.split("\0").filter(Boolean).flatMap((entry: string) => {
				const path = entry.length > 3 ? entry.slice(3) : entry;
				return path ? [path] : [];
			}),
		);
		const divergesFromSource = (path: string) => {
			try {
				const inCheckout = readFileSync(join(w.path, path));
				try {
					return !inCheckout.equals(readFileSync(join(w.source, path)));
				} catch {
					return true; // missing or unreadable in the source: checkout content is unique
				}
			} catch {
				return true; // missing in the checkout (a deletion) or unreadable: conservative dirt
			}
		};
		const dirtyPaths = diff.changes
			.map((change: { path: string }) => change.path)
			.filter((path: string) => !committed.has(path) && statusPaths.has(path) && divergesFromSource(path));
		return { head, status, diff, dirtyPaths };
	}

	async function finish(ctx: ExtensionContext, action: Finish, signal?: AbortSignal) {
		const w = current(ctx);
		try {
			await matchCheckout(w, signal);
		} catch (error) {
			// Reconciliation path: the checkout was removed outside the extension
			// (plain ovnfs rm, manual cleanup). When its path is truly gone, the
			// removal goal is already achieved and nothing can be preserved or
			// inspected any more — the only correct move is to report what evidence
			// of the task branch remains in the source and clear the stale state.
			// Blocking instead soft-locks the session: this same integrity error
			// hits every file tool while the workspace stays active.
			if (await lstat(w.path).then(() => false, cause => errCode(cause) === "ENOENT")) {
				const missing = `Checkout ${w.path} is already missing.`;
				if (action === "check") return `${missing} Nothing changed. Use workspace_finish with action keep-branch to clear the stale workspace record.`;
				const tip = await omp.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`], { cwd: w.source, signal, timeout: CONFIG_TIMEOUT });
				const evidence = tip.code === 0
					? `Local branch ${w.branch} remains in the source at ${tip.stdout.trim()}.`
					: `${tip.code === 1 ? `No local branch ${w.branch} in the source.` : `Could not verify local branch ${w.branch} in the source.`} Check the remote or PR for any published work.`;
				if (scoping(ctx)) await scopeTo(ctx, null);
				save(ctx, undefined);
				return `${missing} It was removed outside the extension. ${evidence} Workspace state cleared; tools now use ${w.origin}.`;
			}
			throw error;
		}
		if ((await git(w.path, ["branch", "--show-current"], signal)).trim() !== w.branch) {
			throw new Error(`Expected branch ${w.branch}; checkout retained. Switch back to ${w.branch} in ${w.path} before retrying.`);
		}
		const { head, status: statusBefore, diff, dirtyPaths } = await inspectTask(w, signal);
		if (action !== "check" && lsp) {
			// The scoped LSP adapter keeps a language-server client rooted in the checkout.
			// Stop only clients registered for that exact root; otherwise finish can never
			// remove a checkout after successful navigation. Deep-imported host lifecycle
			// API: OMP exposes no public per-root LSP shutdown on `omp.pi` (19.8.14).
			try {
				await shutdownStaleClients(lsp.cwd, [], signal);
				lsp = undefined;
			} catch {
				// The process scan below remains authoritative when shutdown is unavailable.
			}
		}
		const users = await checkoutUsers(w.path);
		const blockers = [
			...(dirtyPaths.length ? [`uncommitted task changes: ${dirtyPaths.join(", ")}`] : []),
			...(users.length ? [`live processes: ${users.join(", ")}`] : []),
		];
		const idleHint = "Close the listed shells or previews and retry when the checkout is idle.";
		const nextSteps = [
			dirtyPaths.length ? `Commit changes you want to keep with workspace_commit${w.active ? "" : " (call workspace_resume first)"}, then retry.` : "",
			users.length ? idleHint : "",
			blockers.length && w.active ? "Use workspace_exit if you want to leave the checkout in place." : "",
		].filter(Boolean).join(" ");
		if (action === "check") return `Workspace ${w.path}: ${blockers.join("; ") || "clean and unused"}; ${head === w.base ? "no task commits" : `tip ${head}`}. Nothing changed. ${nextSteps || "When ready, keep-branch removes the checkout and keeps any task commits locally; it does not push."}`;
		if (users.length || (action !== "discard" && dirtyPaths.length)) throw new Error(`Checkout retained at ${w.path}: ${blockers.join("; ")}. ${nextSteps}`);

		let preserved = "no task commits";
		if (action === "land") {
			const defaultRef = await omp.exec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: w.source, signal, timeout: CONFIG_TIMEOUT });
			const defaultBranch = defaultRef.stdout.trim().replace(/^origin\//, "");
			if (!w.sourceBranch || ["main", "master", defaultBranch].includes(w.sourceBranch)) throw new Error("Refusing to land directly on the default branch. Use keep-branch and open a PR.");
			if ((await git(w.source, ["branch", "--show-current"], signal)).trim() !== w.sourceBranch || (await git(w.source, ["rev-parse", "HEAD"], signal)).trim() !== w.sourceTip) {
				throw new Error("The source branch or its tip changed; checkout retained.");
			}
			await run("ovnfs", ["land", w.name], w.source, signal, ALL_TIMEOUT);
			preserved = `landed on ${w.sourceBranch}`;
		} else if (action === "keep-branch" && head !== w.base) {
			const target = `refs/heads/${w.branch}`;
			const previous = await omp.exec("git", ["rev-parse", "--verify", "--quiet", target], { cwd: w.source, signal, timeout: CONFIG_TIMEOUT });
			if (previous.code === 0 && previous.stdout.trim() !== head) throw new Error(`Source already has a different ${w.branch}; checkout retained.`);
			if (previous.code === 1) await run("ovnfs", ["apply", w.name, `--branch=${w.branch}`], w.source, signal, ALL_TIMEOUT);
			else if (previous.code !== 0) throw new Error(`Cannot verify branch ${w.branch} in source; checkout retained.`);
			if ((await git(w.source, ["rev-parse", "--verify", target], signal)).trim() !== head) throw new Error("Task branch not preserved at the expected tip; checkout retained.");
			preserved = `preserved ${w.branch} at ${head}`;
		} else if (action === "discard") {
			preserved = "discard requested; unpublished commits are not force-removed";
		}

		await matchCheckout(w, signal);
		const finalUsers = await checkoutUsers(w.path);
		if (finalUsers.length) throw new Error(`Checkout retained: live processes ${finalUsers.join(", ")}. ${idleHint} Work outcome: ${preserved}.`);
		if (action !== "discard") {
			const finalHead = (await git(w.path, ["rev-parse", "HEAD"], signal)).trim();
			const finalDiff = JSON.parse(await run("ovnfs", ["--json", "diff", w.name], w.source, signal, ALL_TIMEOUT));
			if (finalHead !== head || JSON.stringify(finalDiff.changes) !== JSON.stringify(diff.changes) ||
				await git(w.path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], signal) !== statusBefore) {
				throw new Error(`Checkout changed during finish; retained. Inspect it again with workspace_finish action check. Work outcome: ${preserved}.`);
			}
		}
		signal?.throwIfAborted();
		await run("ovnfs", ["rm", w.name], w.source, undefined, ALL_TIMEOUT);
		if ((await inventory(w.source)).some(row => same(w, row))) throw new Error(`ovnfs still lists ${w.path}; checkout retained.`);
		if (scoping(ctx)) await scopeTo(ctx, null);
		save(ctx, undefined);
		return `Workspace removed: ${w.path} (${preserved}). Tools now use ${w.origin}. No push or PR changes made by finish.`;
	}

	omp.registerTool({
		name: "workspace_finish", label: "Finish workspace", description: "Call alone when the checkout is no longer needed (merged, closed, or handed off). Use workspace_exit to pause without removing it. Default keep-branch preserves committed work locally and removes a clean, idle checkout; it does not push or change the PR.",
		parameters: Type.Object({ action: Type.Optional(Type.Union([Type.Literal("check"), Type.Literal("keep-branch")], { description: "check: preview blockers without changing anything. keep-branch: finish, or clear a stale record if the checkout is already gone." })) }), approval: "write", loadMode: "essential",
		async execute(_id, args, signal, _update, ctx) {
			single(ctx);
			return text(await finish(ctx, args.action ?? "keep-branch", signal));
		},
	});

	omp.registerTool({
		name: "workspace_pr", label: "Open workspace PR", description: "Push the workspace branch to origin and open or link its pull request WITHOUT finishing the workspace: the checkout stays active for the CI/review loop. Requires a fully committed state; commit with workspace_commit first. Idempotent: on an existing PR it pushes and reports the link.",
		parameters: Type.Object({
			title: Type.Optional(Type.String({ description: "PR title; defaults to the oldest task commit subject." })),
			body: Type.Optional(Type.String()),
			draft: Type.Optional(Type.Boolean()),
			base: Type.Optional(Type.String({ description: "PR base branch; gh defaults to the repository default branch." })),
		}), approval: "write", loadMode: "essential",
		async execute(_id, args, signal, _update, ctx) {
			single(ctx);
			const w = current(ctx);
			await matchCheckout(w, signal);
			if ((await git(w.path, ["branch", "--show-current"], signal)).trim() !== w.branch) throw new Error(`Expected branch ${w.branch}; nothing was pushed.`);
			const { head, dirtyPaths } = await inspectTask(w, signal);
			if (dirtyPaths.length) throw new Error(`Uncommitted task changes: ${dirtyPaths.join(", ")}. Commit them first; nothing was pushed.`);
			if (head === w.base) throw new Error("No task commits to publish.");
			if (typeof args.base === "string" && args.base.startsWith("-")) throw new Error("Invalid PR base branch.");
			await run("git", ["push", "-u", "origin", w.branch], w.path, signal, ALL_TIMEOUT);
			// Platform by the origin host: gitlab anywhere in the remote means glab,
			// everything else keeps the gh/GitHub flow. Self-hosted instances with
			// gitlab in their hostname are covered; exotic hosts default to gh.
			const remote = (await git(w.path, ["remote", "get-url", "origin"], signal)).trim();
			const gitlab = /gitlab/i.test(remote);
			const tool = gitlab ? "glab" : "gh";
			const view = gitlab
				? await omp.exec("glab", ["mr", "view", w.branch, "--output", "json"], { cwd: w.path, signal, timeout: ALL_TIMEOUT })
				: await omp.exec("gh", ["pr", "view", w.branch, "--json", "number,url,state"], { cwd: w.path, signal, timeout: ALL_TIMEOUT });
			let pr: WorkspacePr;
			let existed = false;
			if (view.code === 0) {
				const parsed = JSON.parse(view.stdout) as { number?: number; iid?: number; url?: string; web_url?: string };
				const num = gitlab ? parsed.iid : parsed.number;
				const link = gitlab ? parsed.web_url : parsed.url;
				if (!num || !link) throw new Error(`Unexpected ${tool} view reply; PR state not recorded.`);
				pr = { number: num, url: link };
				existed = true;
			} else {
				const title = args.title?.trim() ||
					(await git(w.path, ["log", "--reverse", "--format=%s", `${w.base}..${head}`], signal)).split("\n")[0]?.trim() ||
					w.branch;
				const createArgs = gitlab
					? ["mr", "create", "--source-branch", w.branch, "--title", title, "--description", args.body ?? "", "--yes", "--push=false"]
					: ["pr", "create", "--head", w.branch, "--title", title, "--body", args.body ?? ""];
				if (args.draft) createArgs.push("--draft");
				if (args.base) createArgs.push(gitlab ? "--target-branch" : "--base", args.base);
				const created = await run(tool, createArgs, w.path, signal, ALL_TIMEOUT);
				const url = created.trim().split(/\s+/).find((part: string) => /^https?:\/\/\S+\/(pull|merge_requests)\/\d+/.test(part));
				const number = url && /(\d+)$/.exec(url.split("?")[0])?.[1];
				if (!url || !number) throw new Error(`PR created but its URL could not be verified: ${created.trim()}`);
				pr = { number: Number(number), url };
			}
			save(ctx, { ...w, pr });
			return text(`${existed ? "Existing" : "Created"} PR #${pr.number}: ${pr.url}\nWorkspace stays active at ${w.path} for the CI/review loop. Commit fixes and re-run workspace_pr (or plain git push) to update the PR; finish the workspace only after merge, closure, or explicit handoff.`);
		},
	});

	const SWEEP_STALE_MS = 15 * 60 * 1000;

	async function sessionLeases(cwd: string, me: string, owners: string[], signal?: AbortSignal) {
		const report = JSON.parse(await run("omp", ["session", "lease", "--json", "--", me, ...owners], cwd, signal));
		if (!Array.isArray(report?.held) || !Array.isArray(report.unknown) ||
			[...report.held, ...report.unknown].some(id => typeof id !== "string") ||
			!report.held.includes(me) || report.unknown.includes(me)) {
			throw new Error("Cannot verify ownership leases against this session's broker.");
		}
		return { held: new Set<string>(report.held), unknown: new Set<string>(report.unknown) };
	}

	function orphanPathBlocker(row: RegistryRow, checkouts: Checkout[]) {
		if (checkouts.some(item => item.name === row.name || item.path === row.path)) return "checkout name or path still in OVNFS";
		try {
			lstatSync(row.path);
			return "checkout path still exists";
		} catch (error) {
			if (errCode(error) !== "ENOENT") return `checkout path unknown: ${message(error)}`;
		}
	}

	async function removeOrphan(entry: RegistryEntry, cwd: string, me: string, signal?: AbortSignal) {
		const { row, contents } = entry;
		const lease = tryAcquireSessionLease(row.owner);
		if (!lease) throw new Error("owner session took the lease");
		let releaseWarning = "";
		try {
			const checkouts = await inventory(cwd, signal);
			if ((await scanCheckoutUsers([row.path])).get(row.path)?.length) throw new Error("checkout acquired live processes");
			// A reservation can be local-only when the broker is offline. Verify it from another process.
			const { held, unknown } = await sessionLeases(cwd, me, [row.owner], signal);
			if (!held.has(row.owner) || unknown.has(row.owner)) throw new Error("owner lease reservation could not be verified");
			lease.assertHeld();
			signal?.throwIfAborted();
			const blocker = orphanPathBlocker(row, checkouts);
			if (blocker) throw new Error(blocker);
			const file = registryFile(row.name);
			if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== contents) throw new Error("registry entry changed during sweep");
			unlinkSync(file);
		} finally {
			try {
				lease.release();
			} catch (error) {
				releaseWarning = `; could not confirm lease release: ${message(error)}`;
			}
		}
		return releaseWarning;
	}

	async function sweepWorkspaces(ctx: ExtensionContext, apply: boolean, signal?: AbortSignal, names?: ReadonlySet<string>) {
		const rows = readRegistry();
		const entries = names ? rows.filter(({ row }) => names.has(row.name)) : rows;
		const eligible: string[] = [];
		const removed: string[] = [];
		if (!entries.length) return { report: "No matching workspace registry entries.", eligible, removed };
		const me = ctx.sessionManager.getSessionId();
		const cwd = anchorOf(ctx);
		let checkouts, users, leases;
		try {
			checkouts = await inventory(cwd, signal);
			users = await scanCheckoutUsers(entries.map(({ row }) => row.path));
			leases = await sessionLeases(cwd, me, [...new Set(entries.map(({ row }) => row.owner))].filter(owner => owner !== me), signal);
		} catch (error) {
			const blocked = message(error);
			return { report: `Workspace sweep blocked: ${blocked} Nothing was removed.`, eligible, removed, blocked };
		}
		const lines: string[] = [];
		for (const entry of entries.sort((a, b) => a.row.name < b.row.name ? -1 : 1)) {
			const { row } = entry;
			const exists = checkouts.some(item => same(row, item));
			const blockers: string[] = [];
			const processes = users.get(row.path) ?? [];
			if (processes.length) blockers.push(`${processes.length} live process${processes.length === 1 ? "" : "es"}`);
			if (leases.unknown.has(row.owner)) blockers.push("owner session lease unknown");
			else if (row.owner === me || leases.held.has(row.owner)) blockers.push("owner session active (lease held)");
			if (!exists) {
				const pathBlocker = orphanPathBlocker(row, checkouts);
				if (pathBlocker) {
					lines.push(`• ${row.name} — keep — ${pathBlocker}`);
				} else if (blockers.length) {
					lines.push(`• ${row.name} — ORPHANED, kept — checkout missing; ${blockers.join("; ")}`);
				} else if (!apply) {
					eligible.push(row.name);
					lines.push(`• ${row.name} — ORPHANED, eligible — checkout missing; owner lease free; no live processes found`);
				} else {
					try {
						const warning = await removeOrphan(entry, cwd, me, signal);
						removed.push(row.name);
						lines.push(`• ${row.name} — removed orphaned registry entry${warning}`);
					} catch (error) {
						lines.push(`• ${row.name} — ORPHANED, kept — ${message(error)}`);
					}
				}
				continue;
			}
			if (apply || ctx.mode === "print") {
				lines.push(`• ${row.name} — keep — checkout still exists`);
				continue;
			}
			// PR state is context for the recommendation, not a safety gate:
			// everything-pushed already means removal loses nothing.
			let prState = "";
			if (row.pr) {
				const gl = /gitlab/i.test(row.pr.url);
				const view = gl
					? await omp.exec("glab", ["mr", "view", row.pr.url, "--output", "json"], { timeout: CONFIG_TIMEOUT, signal })
					: await omp.exec("gh", ["pr", "view", row.pr.url, "--json", "state"], { timeout: CONFIG_TIMEOUT, signal });
				if (view.code === 0) {
					try {
						const raw = String(JSON.parse(view.stdout).state ?? "");
						// glab states are lowercase "opened"/"merged"/"closed".
						prState = raw.toUpperCase().replace("OPENED", "OPEN");
					} catch { prState = "unknown"; }
				} else prState = "unknown";
			}
			const evidence: string[] = [];
			const heartbeatMs = Date.now() - Date.parse(row.updatedAt);
			if (!Number.isFinite(heartbeatMs)) blockers.push("owner heartbeat unknown");
			else if (heartbeatMs < SWEEP_STALE_MS) blockers.push(`recent owner heartbeat (${Math.max(1, Math.round(heartbeatMs / 60000))}m ago)`);
			try {
				const { head, dirtyPaths } = await inspectTask(row, signal);
				if (dirtyPaths.length) blockers.push(`uncommitted changes: ${dirtyPaths.slice(0, 3).join(", ")}${dirtyPaths.length > 3 ? "…" : ""}`);
				if (head === row.base) {
					evidence.push("no task commits");
				} else {
					const remote = await omp.exec("git", ["ls-remote", "origin", `refs/heads/${row.branch}`], { cwd: row.path, timeout: CONFIG_TIMEOUT, signal });
					const remoteTip = remote.code === 0 && remote.stdout.trim() ? remote.stdout.trim().split(/\s+/)[0] : "";
					if (remoteTip === head) evidence.push("all commits pushed to origin");
					else blockers.push(remoteTip ? "unpushed commits" : "branch not on origin");
				}
			} catch (error) {
				blockers.push(`inspection failed: ${message(error)}`);
			}
			if (row.pr) {
				if (prState === "OPEN") blockers.push(`PR #${row.pr.number} open`);
				else if (prState === "MERGED") evidence.push(`PR #${row.pr.number} merged`);
				else evidence.push(`PR #${row.pr.number} ${prState.toLowerCase() || "state unknown"}`);
			}
			const verdict = blockers.length === 0 && evidence.length > 0 ? "REMOVE CANDIDATE" : "keep";
			const why = blockers.length ? `blockers: ${blockers.join("; ")}` : `evidence: ${evidence.join("; ")}`;
			lines.push(`• ${row.name} — ${verdict} — ${why}${row.owner === me ? " (this session)" : ""}`);
		}
		const result = apply
			? `${removed.length} orphaned registry ${removed.length === 1 ? "entry" : "entries"} removed; no checkouts touched`
			: "evaluation only, nothing was removed";
		const hint = apply ? "" : "\nUse /workspace-sweep --apply to remove eligible registry entries only. Existing checkouts still require workspace_finish.";
		return { report: `Workspace sweep (${entries.length}) — ${result}:\n${lines.join("\n")}${hint}`, eligible, removed };
	}

	async function listWorkspaces(ctx: ExtensionContext, detail: boolean, signal?: AbortSignal): Promise<string> {
		const rows = readRegistry().map(({ row }) => row);
		const loaded = `Workspace extension ${EXTENSION_VERSION} (loaded in this session)`;
		if (!rows.length) return `${loaded}\nWorkspace registry is empty.`;
		const me = ctx.sessionManager.getSessionId();
		const bySource = new Map<string, RegistryRow[]>();
		for (const row of rows) {
			const group = bySource.get(row.source) ?? [];
			group.push(row);
			bySource.set(row.source, group);
		}
		const inventories = new Map<string, Checkout[]>();
		for (const source of bySource.keys()) inventories.set(source, await inventory(source, signal).catch(() => []));
		const users = await scanCheckoutUsers(rows.map(row => row.path));
		const lines: string[] = [];
		for (const row of rows.sort((a, b) => a.name < b.name ? -1 : 1)) {
			const inventoryRows = inventories.get(row.source) ?? [];
			const exists = inventoryRows.some(item => same(row, item));
			const processes = users.get(row.path) ?? [];
			const flags = [
				row.active ? "active" : "paused",
				row.owner === me ? "this session" : `owner ${row.owner.slice(0, 8)}…`,
				exists ? undefined : "CHECKOUT MISSING",
				row.pr ? `PR #${row.pr.number} ${row.pr.url}` : undefined,
				processes.length ? `${processes.length} live process${processes.length === 1 ? "" : "es"}` : undefined,
			];
			if (detail && exists) {
				try {
					const diff = JSON.parse(await run("ovnfs", ["--json", "diff", row.name], row.source, signal, ALL_TIMEOUT));
					const count = Array.isArray(diff.changes) ? diff.changes.length : "?";
					flags.push(`diff: ${count} path${count === 1 ? "" : "s"}`);
				} catch (error) {
					flags.push(`diff unknown: ${message(error)}`);
				}
			}
			const updated = "updatedAt" in row && typeof row.updatedAt === "string" ? row.updatedAt.replace(/\.\d+Z$/, "Z") : "unknown time";
			const ownerVersion = typeof row.extensionVersion === "string" ? row.extensionVersion : "not reported";
			lines.push(`• ${row.name} — ${flags.filter(Boolean).join(" — ")}\n  ${row.branch} @ ${row.path}\n  updated ${updated}; owner extension: ${ownerVersion}`);
		}
		const hint = rows.length && !detail ? "\nUse workspace_list with detail:true (or /workspace-list --detail) for ovnfs diff state." : "";
		return `${loaded}\nWorkspace registry (${rows.length}):\n${lines.join("\n")}${hint}`;
	}

	omp.registerTool({
		name: "workspace_list", label: "List workspaces", description: "List registered ovnfs workspaces, including state, owner, extension version, branch, PR, live processes, and checkout validity. Read-only.",
		parameters: Type.Object({ detail: Type.Optional(Type.Boolean({ description: "Also compute the ovnfs diff state per workspace (slower)." })) }), approval: "read", loadMode: "essential",
		async execute(_id, args, signal, _update, ctx) {
			return text(await listWorkspaces(ctx, args.detail === true, signal));
		},
	});

		omp.registerTool({
		name: "workspace_sweep", label: "Sweep workspaces", description: "Read-only cleanup evaluation across all registered workspaces. Shows eligible orphaned registry entries and manual checkout cleanup candidates, with blockers. Removes nothing.",
		parameters: Type.Object({}), approval: "read", loadMode: "essential",
		async execute(_id, _args, signal, _update, ctx) {
			single(ctx);
			return text((await sweepWorkspaces(ctx, false, signal)).report);
		},
	});

	omp.registerCommand("workspace-sweep", {
		description: "Preview workspace cleanup; --apply removes verified orphaned registry entries only",
		handler: async (args, ctx) => {
			const [option, ...names] = args.trim().split(/\s+/);
			if ((option && option !== "--apply") || names.some(name => !/^omp-ws-[a-z0-9-]+$/.test(name))) {
				ctx.ui.notify("Usage: /workspace-sweep [--apply [workspace names…]]", "warning");
				return;
			}
			await ctx.waitForIdle();
			const result = await sweepWorkspaces(ctx, option === "--apply", undefined, names.length ? new Set(names) : undefined);
			if (ctx.mode === "print") {
				const { eligible, removed, blocked } = result;
				process.stdout.write(`${JSON.stringify({ eligible, removed, blocked })}\n`);
			} else {
				ctx.ui.notify(result.report, "info");
			}
		},
	});

	omp.registerCommand("workspace-list", {
		description: "List registered workspaces across sessions: /workspace-list [--detail]",
		async handler(args, ctx) {
			const detail = args.includes("--detail");
			await ctx.waitForIdle();
			ctx.ui.notify(await listWorkspaces(ctx, detail), "info");
		},
	});

	omp.registerCommand("workspace-main", {
		description: "Allow intentional direct edits to the primary checkout: once | on | off",
		async handler(args, ctx) {
			const mode = args.trim();
			if (mode !== "off" && mode !== "once" && mode !== "on") throw new Error("Usage: /workspace-main once|on|off");
			if (workspace?.active && mode !== "off") throw new Error("Pause the workspace before enabling direct primary-checkout edits.");
			mainWrites = mode;
			ctx.ui.notify(`Direct primary-checkout file edits: ${mode}.`, "info");
		},
	});

	omp.registerCommand("workspace-unscoped", {
		description: "Set policy for tools without a scoped-cwd contract: strict | read-open | open (persisted)",
		async handler(args, ctx) {
			const mode = args.trim();
			if (mode !== "strict" && mode !== "read-open" && mode !== "open") throw new Error("Usage: /workspace-unscoped strict|read-open|open");
			await writeUnscopedPolicy(mode);
			const detail = mode === "strict" ? "all six fail closed" : mode === "read-open" ? "find and ast_grep fail open; eval, task, debug, and ast_edit fail closed (use workspace_commit for OMP commits)" : "all six fail open in the original session cwd";
			ctx.ui.notify(`Workspace unscoped-tool policy: ${mode}; ${detail}.`, "info");
		},
	});

	omp.registerCommand("workspace-finish", {
		description: "Inspect or finish the owned workspace: check | keep-branch | land | discard",
		async handler(args, ctx) {
			const action = args.trim() || "keep-branch";
			if (action !== "keep-branch" && action !== "check" && action !== "land" && action !== "discard") throw new Error("Usage: /workspace-finish check|keep-branch|land|discard");
			await ctx.waitForIdle();
			const w = current(ctx);
			if ((action === "land" || action === "discard") && !(await ctx.ui.confirm(`${action === "land" ? "Land" : "Discard"} task workspace?`, `${w.path}\n${action === "land" ? `Target: ${w.sourceBranch} at ${w.source}` : "Uncommitted workspace files would be lost."}`))) return;
			ctx.ui.notify(await finish(ctx, action), "info");
		},
	});

	const lspArgs = new omp.pi.LspTool({ cwd: process.cwd(), settings: omp.pi.Settings.isolated(), hasUI: false }).parameters;
	omp.registerTool({
		name: "workspace_commit", label: "Workspace commit", description: "OMP selective commit helper for the active ovnfs workspace. Call alone. Start with action draft, optionally take/drop/only, then commit; draft targets the active checkout by default.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("draft"), Type.Literal("show"), Type.Literal("take"), Type.Literal("drop"), Type.Literal("only"), Type.Literal("diff"), Type.Literal("commit")]),
			draft: Type.Optional(Type.String()),
			path: Type.Optional(Type.String()),
			units: Type.Optional(Type.Array(Type.String())),
			grep: Type.Optional(Type.String()),
			globs: Type.Optional(Type.Array(Type.String())),
			subject: Type.Optional(Type.String()),
			body: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
			fixes: Type.Optional(Type.Array(Type.Union([Type.Number(), Type.String()]))),
			amend: Type.Optional(Type.Boolean()),
			noVerify: Type.Optional(Type.Boolean()),
			allowEmpty: Type.Optional(Type.Boolean()),
			agents: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
			repo: Type.Optional(Type.String()),
		}), approval: "write", loadMode: "essential",
		async execute(id, args, signal, _update, ctx) {
			single(ctx);
			const cwd = await activeDir(ctx);
			const w = current(ctx);
			let repo = w.path;
			if (args.repo !== undefined) {
				if (args.action !== "draft") throw new Error("repo is only accepted with action draft.");
				const target = await physical(anchored(args.repo, w.path));
				if (!within(w.path, target)) throw new Error(`workspace_commit repo must be inside ${w.path}`);
				repo = target;
			}
			const settings = await omp.pi.Settings.loadReadOnly({ cwd });
			commitState = { ctx, cwd: repo, settings };
			if (commitPrelude.enabled?.() === false) throw new Error("OMP commit is disabled in settings.");
			const params: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(args)) if (value !== undefined) params[key] = value;
			if (args.action === "draft") {
				params.repo = repo;
			} else {
				const draft = args.draft ?? currentDraft;
				if (!draft) throw new Error("No active draft; call workspace_commit with action draft first.");
				params.draft = draft;
			}
			const result = await commitPrelude.invoke(params, { session: commitSession, toolCallId: id, signal });
			const details = result.details as { id?: string; receipt?: { remaining?: { id?: string } } } | undefined;
			if (args.action === "draft" && typeof details?.id === "string") currentDraft = details.id;
			if (args.action === "commit" && typeof details?.receipt?.remaining?.id === "string") currentDraft = details.receipt.remaining.id;
			return result;
		},
	});

	omp.registerTool({
		name: "workspace_lsp", label: "Workspace LSP", description: "Read-only native OMP LSP rooted in the active ovnfs checkout: definitions, references, hover, symbols, and file or workspace diagnostics. Use relative paths.",
		parameters: lspArgs, approval: "read", loadMode: "essential",
		async execute(id, args, signal, onUpdate, ctx) {
			const cwd = await activeDir(ctx);
			if (!omp.pi.LSP_READONLY_ACTIONS.has(args.action)) throw new Error("workspace_lsp only permits read-only operations; it cannot safely authorize server-returned edits outside the checkout.");
			const w = current(ctx);
			if (args.file && args.file !== "*") {
				const file = anchored(args.file, cwd);
				const globAt = args.action === "diagnostics" ? file.search(/[*?\[{]/) : -1;
				const target = globAt >= 0 ? dirname(file.slice(0, globAt)) : file;
				if (URI.test(target) || !within(w.path, await physical(target))) throw new Error(`LSP file outside the active workspace: ${args.file}`);
			}
			if (lsp?.cwd !== cwd) {
				const settings = await omp.pi.Settings.loadReadOnly({ cwd: ctx.cwd });
				const session: Pick<ToolSession, "cwd" | "hasUI" | "settings" | "lspReadOnly"> = { cwd, hasUI: ctx.hasUI, settings, lspReadOnly: true };
				lsp = { cwd, tool: new omp.pi.LspTool(session as ToolSession) };
			}
			return lsp.tool.execute(id, args, signal, onUpdate);
		},
	});

	omp.on("tool_call", async (event, ctx) => {
		const { toolName } = event;
		if (Object.hasOwn(DIRECT, toolName) && event.parentToolCallId) return block("Call workspace tools directly, not through bash or eval.");
		if (ctx.agent.kind !== "main") return;
		const active = Boolean(workspace?.active);
		// Native scoped execution carries every tool into the checkout itself:
		// relative inputs, the bash start directory, eval kernels, subagent
		// spawns, and the LSP root all follow the execution root, so the
		// rewrites and capability blocks below are only needed on hosts without
		// it (19.8.14) or when the scope was lost.
		const native = active && scoped(ctx);
		if (active && toolName === "lsp" && !native) return block("Use workspace_lsp while the workspace is active; native lsp would use the source checkout.");
		if (active && !native && Object.hasOwn(UNSCOPED, toolName)) {
			const policy = await readUnscopedPolicy();
			const allowed = policy === "open" || (policy === "read-open" && Object.hasOwn(READ_OPENABLE, toolName));
			if (!allowed) {
				const commitHint = toolName === "eval" ? " Use workspace_commit for OMP selective commits while active." : "";
				return block(`${toolName} has no verified workspace-cwd contract (policy: ${policy}). Use scoped file tools, bash, or workspace_lsp; workspace_exit pauses scope.${commitHint} The user can loosen this with /workspace-unscoped read-open|open.`);
			}
		}
		const mutates = toolName === "write" || toolName === "edit";
		if (!mutates && !(active && ["read", "grep", "glob", "bash", "ast_grep", "find"].includes(toolName))) return;
		try {
			const input: Args = event.input as Args;
			const cwd = active ? await activeDir(ctx) : anchorOf(ctx);
			if (!mutates) {
				// Scoped read/search/bash inputs resolve in the checkout natively.
				if (native) return;
				if (toolName === "bash") return { input: { ...input, command: `cd -- ${quote(cwd)} || exit 1\n${input.command}` } };
				const path = typeof input.path === "string" && input.path.trim() ? input.path : ".";
				// find takes one file or directory (no semicolon list); the search tools take a path list.
				return { input: { ...input, path: toolName === "find" ? anchored(path, cwd) : anchorPathList(path, cwd) } };
			}

			const primary = active ? undefined : await originFor(anchorOf(ctx));
			const primaryRoot = active ? current(ctx).source : primary?.root;
			if (!active && !primary?.protected) return;
			let touchedPrimary = false;
			const rewrite = async (target: string) => {
				const unwrapped = omp.pi.unwrapHashlineHeaderPath(target);
				// Non-file URLs cannot be a lexical or symlinked path inside the local primary
				// checkout. Pass them to the tool's own URL router instead of widening a local
				// filesystem guard into a block on cfg://, ssh://, or host-owned schemes.
				if (URI.test(unwrapped)) {
					if (unwrapped.toLowerCase().startsWith("file://")) throw new Error(`Cannot verify file URL mutation scope: ${unwrapped}`);
					return target;
				}
				const explicit = isAbsolute(unwrapped) || unwrapped === "~" || unwrapped.startsWith("~/");
				const absolute = anchored(unwrapped, cwd);
				const canonical = await physical(absolute);
				if (active) {
					const workspaceRoot = current(ctx).path;
					if (within(workspaceRoot, absolute) && !within(workspaceRoot, canonical)) {
						throw new Error(`Refusing ${toolName} through a symlink leaving the active workspace: ${canonical}`);
					}
					if (!explicit && !within(workspaceRoot, canonical)) throw new Error(`Refusing relative ${toolName} escaping the active workspace: ${canonical}`);
				}
				if (primaryRoot && (within(primaryRoot, absolute) || within(primaryRoot, canonical))) touchedPrimary = true;
				return target === unwrapped ? absolute : target.replace(unwrapped, () => absolute);
			};

			let revised: Args;
			if (typeof input.input === "string" && toolName === "edit") {
				const rows = input.input.split("\n");
				let paths = 0;
				for (let i = 0; i < rows.length; i++) {
					const line = rows[i];
					const header = EDIT_HEADER.exec(line);
					if (header) {
						paths++;
						rows[i] = header[1] + await rewrite(header[2].trimEnd());
					}
				}
				if (!paths) throw new Error("Cannot scope this edit payload. Use sloppy open-header edits or write with an explicit target.");
				revised = { input: rows.join("\n") };
			} else if (typeof input.path === "string") {
				const { paths: _derived, ...raw } = input;
				revised = { ...raw, path: await rewrite(input.path) };
				if (toolName === "edit" && Array.isArray(input.edits)) {
					revised.edits = await Promise.all(input.edits.map(async e => typeof e?.rename === "string" ? { ...e, rename: await rewrite(e.rename) } : e));
				}
			} else {
				throw new Error("Cannot identify direct file mutation targets.");
			}
			if (touchedPrimary && active) return block(`Primary checkout protected while the workspace is active: ${primaryRoot}. Write inside ${current(ctx).path}, or pause the workspace first.`);
			if (touchedPrimary && mainWrites === "off") return block(`Primary checkout protected: ${primaryRoot}. Call workspace_start before editing, or ask the user to run /workspace-main once|on.`);
			if (touchedPrimary && mainWrites === "once") mainWrites = "off";
			// Natively scoped inputs stay as the model wrote them: the host resolves
			// and approval-checks them against the execution root. Only the rewrite
			// fallback (19.8.14, or a lost scope) substitites absolute paths.
			return active && !native ? { input: revised } : undefined;
		} catch (error) {
			return block(message(error));
		}
	});
}
