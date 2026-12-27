/**
 * Behavioral harness for the ovnfs-workspace extension.
 * Loads the extension with a mock ExtensionAPI but REAL git/ovnfs processes,
 * a real bare origin remote, and a fake stateful gh. Exercises the tools and
 * the tool_call rewrite hook directly — no model layer involved.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionLeases } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import factory from "../ovnfs-workspace.ts";

const ROOT = mkdtempSync(join(tmpdir(), "omp-ws-harness-"));
const SRC = join(ROOT, "repo");
let failures = 0;

function check(name: string, cond: boolean, extra = "") {
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || !extra ? "" : ` — ${extra}`}`);
	if (!cond) failures++;
}

function sh(command: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
	const child = spawn(command, args, { cwd, env: process.env });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", d => (stdout += d));
	child.stderr.on("data", d => (stderr += d));
	child.on("error", error => resolve({ code: 127, stdout, stderr: stderr + error.message }));
	child.on("close", code => resolve({ code: code ?? 1, stdout, stderr }));
	return promise;
}

async function must(command: string, args: string[], cwd: string) {
	const r = await sh(command, args, cwd);
	if (r.code !== 0) throw new Error(`${command} ${args.join(" ")}: ${r.stderr || r.stdout}`);
	return r.stdout;
}

// ---- mock ExtensionAPI ----
const typeStub: unknown = new Proxy({}, { get: () => () => ({}) });
const tools = new Map<string, { execute: CallableFunction }>();
const commands = new Map<string, CallableFunction>();
const listeners = new Map<string, CallableFunction[]>();
const owner = "harness-session-0001";
sessionLeases.set(owner, "held");
let leaseProbe: (() => void) | undefined;
let inventoryFailure = false;
const journal: unknown[] = [];
const omp = {
	typebox: { Type: typeStub },
	exec(command: string, args: string[], opts: { cwd?: string; timeout?: number } = {}) {
		if (command === "omp" && args.slice(0, 4).join(" ") === "session lease --json --") {
			leaseProbe?.();
			const ids = args.slice(4);
			return Promise.resolve({ code: 0, stdout: JSON.stringify({
				held: ids.filter(id => sessionLeases.get(id) === "held"),
				unknown: ids.filter(id => sessionLeases.get(id) === "unknown"),
			}), stderr: "" });
		}
		if (inventoryFailure && command === "ovnfs" && args.join(" ") === "--json ls") {
			return Promise.resolve({ code: 1, stdout: "", stderr: "inventory offline" });
		}
		return sh(command, args, opts.cwd ?? SRC);
	},
	registerTool(def: { name: string }) {
		tools.set(def.name, def as never);
	},
	registerCommand(name: string, def: { handler: CallableFunction }) {
		commands.set(name, def.handler);
	},
	on(event: string, handler: CallableFunction) {
		listeners.set(event, [...(listeners.get(event) ?? []), handler]);
	},
	appendEntry(customType: string, data: unknown) {
		journal.push({ type: "custom", customType, data });
	},
	pi: {},
};
const piMock = await import("@oh-my-pi/pi-coding-agent");
Object.assign(omp.pi, {
	LspTool: piMock.LspTool,
	Settings: piMock.Settings,
	LSP_READONLY_ACTIONS: piMock.LSP_READONLY_ACTIONS,
	unwrapHashlineHeaderPath: piMock.unwrapHashlineHeaderPath,
});

function makeCtx(cwd: string, notify: (message: string) => void = () => {}) {
	return {
		cwd,
		agent: { kind: "main", id: "Main" },
		hasUI: false,
		toolContext: { toolCall: { total: 1 } },
		sessionManager: {
			getSessionId: () => owner,
			getArtifactsDir: () => null,
			getSessionFile: () => null,
			getEntries: () => journal,
			getCwd: () => cwd,
			getExecutionRoot: () => null,
		},
		ui: { setStatus: () => {}, notify, confirm: async () => true },
		waitForIdle: async () => {},
	} as never;
}

factory(omp as never);

async function call(name: string, args: Record<string, unknown>, cwd: string) {
	const tool = tools.get(name);
	if (!tool) throw new Error(`tool not registered: ${name}`);
	const result = await tool.execute(`call-${name}-${Date.now()}`, args, undefined, undefined, makeCtx(cwd));
	const text = result?.content?.[0]?.text;
	return typeof text === "string" ? text : JSON.stringify(result);
}

async function callExpectError(name: string, args: Record<string, unknown>, cwd: string) {
	try {
		const out = await call(name, args, cwd);
		return { error: "", out };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error), out: "" };
	}
}

async function hook(event: Record<string, unknown>, cwd: string) {
	const handlers = listeners.get("tool_call") ?? [];
	let result: unknown;
	for (const handler of handlers) result = await handler(event, makeCtx(cwd));
	return result as { input?: Record<string, unknown>; block?: boolean; reason?: string } | undefined;
}

// ---- fixture ----
mkdirSync(SRC, { recursive: true });
await must("git", ["init", "-q", "-b", "main"], SRC);
await must("git", ["config", "user.name", "Fixture"], SRC);
await must("git", ["config", "user.email", "fixture@example.invalid"], SRC);
mkdirSync(join(SRC, "src"), { recursive: true });
writeFileSync(join(SRC, "src", "main.ts"), "export const marker = 123 as const;\n");
await must("git", ["add", "."], SRC);
await must("git", ["commit", "-qm", "initial"], SRC);
await must("git", ["init", "-q", "--bare", join(ROOT, "origin.git")], ROOT);
await must("git", ["remote", "add", "origin", join(ROOT, "origin.git")], SRC);
await must("git", ["push", "-qu", "origin", "main"], SRC);
await must("git", ["remote", "set-head", "origin", "main"], SRC);
writeFileSync(join(SRC, "untracked.txt"), "source dirty\n");
appendFileSync(join(SRC, "src", "main.ts"), "// user uncommitted edit\n");
process.env.FAKE_GH_LOG = join(ROOT, "gh.log");
process.env.FAKE_GH_STATE = join(ROOT, "gh-state");
process.env.PATH = `${import.meta.dir}/bin:${process.env.PATH}`;

const registryDir = `${process.env.HOME}/.omp/agent/ovnfs-workspaces`;
const ctx = SRC;

// ---------- Scenario A: current base lifecycle + PR ----------
console.log("== scenario A: current base, rewrite hook, pause/resume, workspace_pr, finish ==");
const emptyList = await call("workspace_list", {}, ctx);
const loadedVersion = emptyList.match(/^Workspace extension (\d+\.\d+\.\d+) \(loaded in this session\)/)?.[1];
check("A empty registry reports loaded extension version", Boolean(loadedVersion) && emptyList.includes("registry is empty"), emptyList);
const noWorkspace = await callExpectError("workspace_resume", {}, ctx);
check("A resume without an owned workspace refuses", /no owned workspace/.test(noWorkspace.error), noWorkspace.error);
const startA = await call("workspace_start", { task: "alpha" }, ctx);
check("A start active", startA.includes("Workspace active:"), startA);
const checkoutA = startA.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("A checkout under ~/checkouts", checkoutA.startsWith(`${process.env.HOME}/checkouts/omp-ws-alpha`), checkoutA);
check("A untracked baseline visible", existsSync(join(checkoutA, "untracked.txt")), "base 'current' must carry the dirty source state");

// rewrite hook: read/bash/write behavior while active
const readRewrite = await hook({ toolName: "read", input: { path: "src/main.ts" } }, ctx);
check("A read path rewritten", typeof readRewrite?.input?.path === "string" && (readRewrite.input.path as string).startsWith(checkoutA), JSON.stringify(readRewrite));
const bashRewrite = await hook({ toolName: "bash", input: { command: "pwd" } }, ctx);
check("A bash cwd rewrite", typeof bashRewrite?.input?.command === "string" && (bashRewrite.input.command as string).includes(`cd -- '${checkoutA}'`), JSON.stringify(bashRewrite));
const primaryWrite = await hook({ toolName: "write", input: { path: join(SRC, "src", "main.ts"), content: "x" } }, ctx);
check("A primary write blocked", primaryWrite?.block === true && /Primary checkout protected/.test(primaryWrite.reason ?? ""), JSON.stringify(primaryWrite));

// registry written
const registryFiles = () => (existsSync(registryDir) ? readdirSync(registryDir).filter(f => f.endsWith(".json")) : []);
const wsA = checkoutA.split("/").pop() ?? "";
check("A registry file exists", registryFiles().includes(`${wsA}.json`), registryFiles().join(","));
const rowA = JSON.parse(readFileSync(join(registryDir, `${wsA}.json`), "utf8"));
check("A registry owner", rowA.owner === "harness-session-0001", rowA.owner);
check("A registry branch", typeof rowA.branch === "string" && rowA.branch.startsWith("ws/alpha"), rowA.branch);

await call("workspace_exit", {}, ctx);
const paused = () => JSON.parse(readFileSync(join(registryDir, `${wsA}.json`), "utf8")).active === false;
const unscopedRead = await hook({ toolName: "read", input: { path: "src/main.ts" } }, ctx);
check("A pause clears routing but keeps the checkout", paused() && unscopedRead === undefined && existsSync(checkoutA));
const secondStart = await callExpectError("workspace_start", { task: "beta" }, ctx);
check("A starting another task points to resume and leaves checkout paused", /workspace_resume/.test(secondStart.error) && paused(), secondStart.error);
await must("git", ["switch", "-c", "wrong-branch"], checkoutA);
const wrongBranch = await callExpectError("workspace_resume", {}, ctx);
check("A resume refuses the wrong branch and leaves checkout paused", /scope unchanged/.test(wrongBranch.error) && paused(), wrongBranch.error);
const wrongFinish = await callExpectError("workspace_finish", {}, ctx);
check("A finish tells which branch to restore without removing anything", wrongFinish.error.includes(`Switch back to ${rowA.branch}`) && existsSync(checkoutA), wrongFinish.error);
await must("git", ["switch", rowA.branch], checkoutA);
const nestedResume = await hook({ toolName: "workspace_resume", parentToolCallId: "parent", input: {} }, ctx);
check("A resume cannot run through a parent tool", nestedResume?.block === true && paused(), JSON.stringify(nestedResume));
const resumeA = await call("workspace_resume", {}, ctx);
const resumedRead = await hook({ toolName: "read", input: { path: "src/main.ts" } }, ctx);
check("A resume restores routing into the original checkout", resumeA.includes(checkoutA) && !paused() && resumedRead?.input?.path === join(checkoutA, "src", "main.ts"), resumeA);

// dirty protection: workspace_pr must refuse with uncommitted changes
writeFileSync(join(checkoutA, "feature.ts"), "export const feature = 1;\n");
const prDirty = await callExpectError("workspace_pr", {}, ctx);
check("A pr refuses dirty", /Uncommitted task changes/.test(prDirty.error), prDirty.error || prDirty.out);

// commit inside checkout, then pr succeeds
await must("git", ["add", "feature.ts"], checkoutA);
await must("git", ["commit", "-qm", "add feature"], checkoutA);
const prA = await call("workspace_pr", { title: "Alpha feature", body: "test body" }, ctx);
check("A pr created", prA.includes("Created PR #42") && prA.includes("https://github.com/fixture/repo/pull/42"), prA);
const remoteBranches = await must("git", ["ls-remote", "--heads", "origin"], SRC);
check("A branch pushed to origin", remoteBranches.includes(rowA.branch), remoteBranches);
check("A still active after pr", prA.includes("Workspace stays active"), prA);
const rowA2 = JSON.parse(readFileSync(join(registryDir, `${wsA}.json`), "utf8"));
check("A registry pr recorded", rowA2.pr?.number === 42 && rowA2.pr?.url.includes("/pull/42"), JSON.stringify(rowA2.pr ?? null));

// idempotent second call reports existing PR
const prA2 = await call("workspace_pr", {}, ctx);
check("A pr idempotent", prA2.includes("Existing PR #42"), prA2);

// list shows the workspace with PR
const listA = await call("workspace_list", {}, ctx);
check("A list shows workspace", listA.includes("omp-ws-alpha") && listA.includes("this session") && listA.includes("PR #42"), listA);
check("A list reports the owner's loaded version", Boolean(loadedVersion) && listA.includes(`owner extension: ${loadedVersion}`), listA);
const pathA = join(registryDir, `${wsA}.json`);
const { extensionVersion: _versionA, ...legacyA } = rowA2;
writeFileSync(pathA, JSON.stringify(legacyA));
const legacyList = await call("workspace_list", {}, ctx);
check("A old registry row remains visible without inventing an owner version", legacyList.includes(wsA) && legacyList.includes("owner extension: not reported") && legacyList.includes(`Workspace extension ${loadedVersion}`), legacyList);

const previewA = await call("workspace_finish", { action: "check" }, ctx);
check("A finish check explains local-only preservation and keeps checkout", previewA.includes("clean and unused") && previewA.includes("does not push") && existsSync(checkoutA) && existsSync(pathA), previewA);
const liveA = spawn("sh", ["-c", "echo ready; exec cat"], { cwd: checkoutA, stdio: ["pipe", "pipe", "ignore"] });
const liveAClosed = new Promise(resolve => liveA.once("close", resolve));
try {
	await new Promise<void>((resolve, reject) => {
		liveA.stdout.once("data", () => resolve());
		liveA.once("error", reject);
	});
	const liveFinish = await callExpectError("workspace_finish", {}, ctx);
	check("A finish identifies live processes and explains when to retry", liveFinish.error.includes(`live processes: ${liveA.pid}`) && liveFinish.error.includes("retry when the checkout is idle") && existsSync(checkoutA), liveFinish.error);
} finally {
	liveA.stdin.end();
	await liveAClosed;
}

// finish keep-branch: branch preserved in source, checkout removed, registry cleaned
const finishA = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("A finish removes workspace and reports no publication", finishA.includes("Workspace removed") && finishA.includes("No push or PR changes"), finishA);
check("A registry cleaned", !registryFiles().includes(`${wsA}.json`), registryFiles().join(","));
const sourceBranchTip = (await must("git", ["rev-parse", "--verify", `refs/heads/${rowA.branch}`], SRC)).trim();
const checkoutHead = remoteBranches.match(new RegExp(`([0-9a-f]{40})\\s+refs/heads/${rowA.branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))?.[1];
check("A branch preserved in source", sourceBranchTip.length === 40 && (!checkoutHead || checkoutHead === sourceBranchTip), `${sourceBranchTip} vs ${checkoutHead}`);

// ---------- Scenario B: origin base excludes untracked ----------
console.log("== scenario B: base origin ==");
const startB = await call("workspace_start", { task: "beta", base: "origin" }, ctx);
const checkoutB = startB.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("B started", checkoutB.includes("omp-ws-beta"), startB);
check("B untracked absent", !existsSync(join(checkoutB, "untracked.txt")), "rev-based checkout must drop untracked nonignored files");
const headB = (await must("git", ["rev-parse", "HEAD"], checkoutB)).trim();
const originTip = (await must("git", ["rev-parse", "origin/main"], SRC)).trim();
check("B head at origin tip", headB === originTip, `${headB} vs ${originTip}`);
const finishB = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("B finish clean", finishB.includes("no task commits"), finishB);

// ---------- Scenario C: take carries a chosen file ----------
console.log("== scenario C: base origin + take ==");
const startC = await call("workspace_start", { task: "gamma", base: "origin", take: ["untracked.txt"] }, ctx);
const checkoutC = startC.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("C started", checkoutC.includes("omp-ws-gamma"), startC);
check("C taken file present", existsSync(join(checkoutC, "untracked.txt")) && readFileSync(join(checkoutC, "untracked.txt"), "utf8") === "source dirty\n", "take must carry exact content");
const finishC = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("C finish clean despite taken file", finishC.includes("Workspace removed"), finishC);

// ---------- Scenario E: phantom baseline dirt must not block finish ----------
console.log("== scenario E: user baseline dirt is not task dirt ==");
const startE = await call("workspace_start", { task: "echo" }, ctx);
check("E started", startE.includes("Workspace active:"), startE);
const finishE = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("E finish clean despite dirty tracked baseline", finishE.includes("Workspace removed"), finishE);

// ---------- Scenario F: agent edit of a baseline-dirty file IS task dirt ----------
console.log("== scenario F: agent edit on dirty baseline is dirt ==");
const startF = await call("workspace_start", { task: "foxtrot" }, ctx);
const checkoutF = startF.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("F started", checkoutF.includes("omp-ws-foxtrot"), startF);
appendFileSync(join(checkoutF, "src", "main.ts"), "// agent edit\n");
await call("workspace_exit", {}, ctx);
const finishF = await callExpectError("workspace_finish", { action: "keep-branch" }, ctx);
check("F finish refuses agent dirt and explains how to commit from paused state", /uncommitted task changes/i.test(finishF.error) && finishF.error.includes("src/main.ts") && finishF.error.includes("workspace_commit (call workspace_resume first)") && existsSync(checkoutF), finishF.error || finishF.out);
await must("git", ["add", "src/main.ts"], checkoutF);
await must("git", ["commit", "-qm", "agent change"], checkoutF);
const finishF2 = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("F finish passes after commit", finishF2.includes("Workspace removed"), finishF2);

// ---------- Scenario G: externally removed checkout reconciles ----------
console.log("== scenario G: external removal reconciles ==");
const startG = await call("workspace_start", { task: "golf" }, ctx);
const checkoutG = startG.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("G started", checkoutG.includes("omp-ws-golf"), startG);
const nameG = checkoutG.split("/").pop() ?? "";
await call("workspace_exit", {}, ctx);
await must("ovnfs", ["rm", nameG], SRC);
// ovnfs rm returns before the mount teardown completes; wait for the path to go.
{
  const deadline = Date.now() + 10_000;
  while (existsSync(checkoutG) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
}
check("G externally removed", !existsSync(checkoutG), checkoutG);
const missingResume = await callExpectError("workspace_resume", {}, ctx);
check("G resume points to finish without clearing the paused record", /workspace_finish/.test(missingResume.error) && registryFiles().includes(`${nameG}.json`), missingResume.error);
const missingCheck = await call("workspace_finish", { action: "check" }, ctx);
check("G check explains how to reconcile and leaves the record intact", missingCheck.includes("keep-branch") && registryFiles().includes(`${nameG}.json`), missingCheck);
const finishG = await call("workspace_finish", { action: "keep-branch" }, ctx);
check("G finish reconciles", finishG.includes("removed outside the extension") && finishG.includes("Workspace state cleared"), finishG);
const readAfter = await hook({ toolName: "read", input: { path: "src/main.ts" } }, ctx);
check("G file tools unblocked after reconcile", readAfter === undefined, JSON.stringify(readAfter));

// ---------- Scenario H: sweep evidence evaluation ----------
console.log("== scenario H: workspace_sweep ==");
const startH = await call("workspace_start", { task: "hotel" }, ctx);
const checkoutH = startH.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
const wsH = checkoutH.split("/").pop() ?? "";
check("H started", checkoutH.includes("omp-ws-hotel"), startH);
writeFileSync(join(checkoutH, "sweep-feature.ts"), "export const sweep = 1;\n");
await must("git", ["add", "sweep-feature.ts"], checkoutH);
await must("git", ["commit", "-qm", "sweep feature"], checkoutH);
await call("workspace_pr", { title: "Sweep test" }, ctx);
const sweep1 = await call("workspace_sweep", {}, ctx);
check("H sweep lists workspace", sweep1.includes(wsH), sweep1);
check("H fresh owner is keep", sweep1.includes("keep") && sweep1.includes("owner session active"), sweep1);
// Simulate a closed owner, age the heartbeat, and merge the PR.
const rowPathH = join(registryDir, wsH + ".json");
const rowH = JSON.parse(readFileSync(rowPathH, "utf8"));
rowH.owner = "closed-owner";
rowH.updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
writeFileSync(rowPathH, JSON.stringify(rowH, null, 2));
writeFileSync(join(process.env.FAKE_GH_STATE!, "pr-42.state"), "MERGED");
const sweep2 = await call("workspace_sweep", {}, ctx);
check("H merged+pushed+idle is remove candidate", sweep2.includes("REMOVE CANDIDATE") && sweep2.includes("all commits pushed") && sweep2.includes("merged"), sweep2);
function fakeRow(slug: string, fields: Record<string, unknown> = {}) {
	const name = `omp-ws-orphan-${slug}`;
	const row = { ...rowH, name, branch: `ws/orphan-${slug}`, path: join(ROOT, name), owner: slug, pr: undefined, ...fields };
	const file = join(registryDir, `${name}.json`);
	writeFileSync(file, JSON.stringify(row));
	return { file, row };
}
async function sweepCommand(args: string) {
	let out = "";
	await commands.get("workspace-sweep")!(args, makeCtx(ctx, value => { out = value; }));
	return out;
}

const orphan = fakeRow("absent", { source: join(ROOT, "missing-source") });
const paused = fakeRow("paused", { active: false });
const unknown = fakeRow("unknown");
const changed = fakeRow("changed");
const reappears = fakeRow("reappears");
const disk = fakeRow("on-disk");
const inventoryOnly = fakeRow("inventory", { path: checkoutH });
const malformed = fakeRow("malformed", { version: 2 });
const symlink = fakeRow("symlink");
rmSync(symlink.file);
symlinkSync(orphan.file, symlink.file);
mkdirSync(disk.row.path);
sessionLeases.set("paused", "held");
sessionLeases.set("unknown", "unknown");

const proc = fakeRow("live-process");
mkdirSync(proc.row.path);
const occupant = spawn("sh", ["-c", "echo ready; exec cat"], { cwd: proc.row.path, stdio: ["pipe", "pipe", "ignore"] });
const ready = Promise.withResolvers<void>();
occupant.once("error", ready.reject);
occupant.stdout.once("data", () => ready.resolve());
await ready.promise;
rmdirSync(proc.row.path);
try {
	const preview = await sweepCommand("");
	check("H preview identifies orphan without removing it", /orphan-absent — ORPHANED, eligible/.test(preview) && existsSync(orphan.file), preview);
	const readOnly = await call("workspace_sweep", { apply: true }, ctx);
	check("H read-only tool cannot apply", readOnly.includes("nothing was removed") && existsSync(orphan.file), readOnly);
	const typo = await sweepCommand("--apply elsewhere");
	check("H unexpected flags do not apply", typo.startsWith("Usage:") && existsSync(orphan.file), typo);

	inventoryFailure = true;
	const blocked = await sweepCommand("--apply");
	check("H unavailable inventory blocks apply", blocked.includes("inventory offline") && existsSync(orphan.file), blocked);
	inventoryFailure = false;
	sessionLeases.delete(owner);
	const disconnected = await sweepCommand("--apply");
	check("H broker without current session blocks apply", disconnected.includes("Cannot verify ownership leases") && existsSync(orphan.file), disconnected);
	sessionLeases.set(owner, "held");

	const outside = fakeRow("outside-selection");
	const selected = [orphan, paused, unknown, changed, reappears, disk, inventoryOnly, malformed, symlink, proc];
	leaseProbe = () => {
		if (sessionLeases.get("changed") === "held") appendFileSync(changed.file, "\n");
		if (sessionLeases.get("reappears") === "held") mkdirSync(reappears.row.path);
	};
	const apply = await sweepCommand(`--apply ${[wsH, ...selected.map(({ row }) => row.name)].join(" ")}`);
	check("H apply removes only the confirmed orphan", apply.includes("1 orphaned registry entry removed") && !existsSync(orphan.file), apply);
	check("H another eligible orphan outside confirmation is kept", existsSync(outside.file), apply);
	rmSync(outside.file);
	check("H paused owner and unknown leases kept", existsSync(paused.file) && existsSync(unknown.file) && apply.includes("lease held") && apply.includes("lease unknown"), apply);
	check("H on-disk checkout and inventory path collision kept", existsSync(disk.file) && existsSync(inventoryOnly.file) && apply.includes("path still exists") && apply.includes("path still in OVNFS"), apply);
	check("H process in a deleted checkout keeps row", /orphan-live-process.*1 live process/.test(apply) && existsSync(proc.file), apply);
	check("H rechecks changed row and reappearing checkout", existsSync(changed.file) && existsSync(reappears.file) && apply.includes("registry entry changed during sweep") && /orphan-reappears.*path still exists/.test(apply), apply);
	check("H unsupported row version and symlink untouched", existsSync(malformed.file) && readdirSync(registryDir).includes(symlink.file.split("/").pop()!), apply);
	check("H apply never removes existing clean checkout or branch", existsSync(rowPathH) && existsSync(checkoutH) && (await must("git", ["branch", "--show-current"], checkoutH)).trim() === rowH.branch, apply);
} finally {
	leaseProbe = undefined;
	occupant.stdin.end();
	for (const { file } of [paused, unknown, disk, inventoryOnly, malformed, symlink, changed, reappears, proc, orphan]) rmSync(file, { force: true });
}
await call("workspace_finish", { action: "keep-branch" }, ctx);

// ---------- Scenario D: misuse guards ----------
console.log("== scenario D: misuse guards ==");
const badBase = await callExpectError("workspace_start", { task: "delta", base: "-rf" }, ctx);
check("D option injection rejected", /not an option/.test(badBase.error), badBase.error);
const badRev = await callExpectError("workspace_start", { task: "delta", base: "refs/does-not-exist" }, ctx);
check("D unknown rev rejected", /Cannot resolve base revision/.test(badRev.error), badRev.error);
const takeWithoutRev = await callExpectError("workspace_start", { task: "delta", take: ["x"] }, ctx);
check("D take requires rev", /take requires a rev-based start/.test(takeWithoutRev.error), takeWithoutRev.error);
const badTake = await callExpectError("workspace_start", { task: "delta", base: "origin", take: ["../escape"] }, ctx);
check("D take traversal rejected", /Unsafe take path/.test(badTake.error), badTake.error);

// ---------- Scenario I: GitLab merge request flow ----------
// A second mini-fixture whose origin path contains "gitlab" — platform
// detection is by the remote URL, so no test hooks needed.
console.log("== scenario I: gitlab workspace_pr ==");
const SRC2 = join(ROOT, "gl-repo");
mkdirSync(SRC2, { recursive: true });
await must("git", ["init", "-q", "-b", "main"], SRC2);
await must("git", ["config", "user.name", "Fixture"], SRC2);
await must("git", ["config", "user.email", "fixture@example.invalid"], SRC2);
writeFileSync(join(SRC2, "main.ts"), "export const gl = 1;\n");
await must("git", ["add", "."], SRC2);
await must("git", ["commit", "-qm", "initial"], SRC2);
mkdirSync(join(ROOT, "gitlab.local"), { recursive: true });
await must("git", ["init", "-q", "--bare", join(ROOT, "gitlab.local", "origin.git")], ROOT);
await must("git", ["remote", "add", "origin", join(ROOT, "gitlab.local", "origin.git")], SRC2);
await must("git", ["push", "-qu", "origin", "main"], SRC2);
await must("git", ["remote", "set-head", "origin", "main"], SRC2);

const startI = await call("workspace_start", { task: "india" }, SRC2);
const checkoutI = startI.match(/Workspace active: ([^\s]+)/)?.[1] ?? "";
check("I started", checkoutI.includes("omp-ws-india"), startI);
writeFileSync(join(checkoutI, "gl-feature.ts"), "export const feature = 1;\n");
await must("git", ["add", "gl-feature.ts"], checkoutI);
await must("git", ["commit", "-qm", "gitlab feature"], checkoutI);
const prI = await call("workspace_pr", { title: "Gitlab MR" }, SRC2);
check("I mr created", prI.includes("merge_requests/42"), prI);
check("I mr url recorded", prI.includes("gitlab.local"), prI);
const ghLogI = readFileSync(process.env.FAKE_GH_LOG!, "utf8");
check("I glab used not gh", /glab mr create/.test(ghLogI) && !/gh pr create.*india/s.test(ghLogI.replace(/glab[^\n]*/g, "")), ghLogI.split("\n").slice(-4).join(" | "));
const prI2 = await call("workspace_pr", {}, SRC2);
check("I idempotent existing", prI2.includes("Existing"), prI2);
// sweep over gitlab PR state: opened is a blocker, merged is evidence
writeFileSync(join(process.env.FAKE_GH_STATE!, "mr-42.state"), "merged");
const wsI = checkoutI.split("/").pop() ?? "";
const rowPathI = join(registryDir, wsI + ".json");
const rowI = JSON.parse(readFileSync(rowPathI, "utf8"));
rowI.owner = "closed-owner";
rowI.updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
writeFileSync(rowPathI, JSON.stringify(rowI, null, 2));
const sweepI = await call("workspace_sweep", {}, SRC2);
check("I sweep gitlab merged candidate", sweepI.includes("REMOVE CANDIDATE") && sweepI.includes("merged"), sweepI);
await call("workspace_finish", { action: "keep-branch" }, SRC2);

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURES`} (fixture ${ROOT})`);
process.exit(failures === 0 ? 0 : 1);
