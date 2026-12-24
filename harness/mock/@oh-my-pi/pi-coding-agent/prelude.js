export function createCommitPrelude() {
	return {
		enabled: () => false,
		invoke: async () => {
			throw new Error("commit prelude is a mock in the verification harness.");
		},
	};
}
