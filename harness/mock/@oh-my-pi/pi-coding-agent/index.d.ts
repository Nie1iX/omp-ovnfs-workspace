// Type stubs for the verification harness mock. The real types come from the
// installed @oh-my-pi/pi-coding-agent when the extension runs inside OMP;
// here they are intentionally loose — the harness tests runtime behavior.
export type ExtensionAPI = any;
export type ExtensionContext = any;
export type ExtensionToolContext = any;
export type ToolSession = any;
export declare class LspTool {
	constructor(session: any);
	parameters: any;
	execute(...args: any[]): Promise<any>;
}
export declare class Settings {
	static isolated(): Settings;
	static loadReadOnly(): Promise<Settings>;
}
export declare const LSP_READONLY_ACTIONS: Set<string>;
export declare const sessionLeases: Map<string, "held" | "unknown">;
export declare function tryAcquireSessionLease(id: string): { assertHeld(): void; release(): void } | null;
export declare function unwrapHashlineHeaderPath(path: string): string;
