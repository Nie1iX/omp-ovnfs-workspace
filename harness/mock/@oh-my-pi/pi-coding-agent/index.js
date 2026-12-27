// Minimal runtime mock of the pi-coding-agent surface the extension uses.
// Types are erased by the TS loader; only runtime values matter here.

export class LspTool {
	constructor(session) {
		this.session = session;
		this.parameters = { type: "object", properties: {} };
	}
	async execute() {
		throw new Error("LspTool is a mock in the verification harness.");
	}
}

export class Settings {
	static isolated() {
		return new Settings();
	}
	static async loadReadOnly() {
		return new Settings();
	}
}

export const LSP_READONLY_ACTIONS = new Set(["definition", "references", "hover", "symbols", "diagnostics"]);

export const sessionLeases = new Map();

export function tryAcquireSessionLease(id) {
	if (sessionLeases.has(id)) return null;
	sessionLeases.set(id, "held");
	return {
		assertHeld() {
			if (sessionLeases.get(id) !== "held") throw new Error("Lease lost");
		},
		release() {
			sessionLeases.delete(id);
		},
	};
}

export function unwrapHashlineHeaderPath(path) {
	return path;
}
