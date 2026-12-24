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

export function unwrapHashlineHeaderPath(path) {
	return path;
}
