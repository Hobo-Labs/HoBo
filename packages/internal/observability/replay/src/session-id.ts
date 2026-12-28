export function newSessionId(prefix: string, startedAtMs: number): string {
	return `${prefix}-${startedAtMs.toString(36)}-${globalThis.crypto.randomUUID()}`;
}
