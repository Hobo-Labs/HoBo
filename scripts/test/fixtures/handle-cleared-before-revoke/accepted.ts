interface Runtime {
	revoke(): Promise<void>;
	flush(): Promise<void>;
}
interface Held {
	readonly runtime: Runtime;
}
declare function exchange(path: string, token: string): Promise<number>;

let session: Held | undefined;
let cached: { token: string } | undefined;
let timer: number | undefined;
const leases = new Map<string, Held>();

export async function end(): Promise<void> {
	const held = session;
	if (held === undefined) return;
	await held.runtime.revoke();
	if (session === held) session = undefined;
}

export async function revoke(): Promise<void> {
	const held = cached;
	if (held === undefined) return;
	const status = await exchange("/api/v1/auth/token/revoke", held.token);
	if (status !== 200) throw new Error("revoke token");
	if (cached === held) cached = undefined;
}

export async function release(id: string): Promise<void> {
	const held = leases.get(id);
	await held?.runtime.revoke();
	leases.delete(id);
}

export async function flushBuffer(held: Held): Promise<void> {
	timer = undefined;
	await held.runtime.flush();
}

export class Writer {
	private held: Held | undefined;

	async close(): Promise<void> {
		try {
			await this.held?.runtime.revoke();
			this.held = undefined;
		} finally {
			timer = undefined;
		}
	}
}

export function pendingTimer(): number | undefined {
	return timer;
}

declare function revokeSession(id: string): Promise<void>;
declare function park(held: Held | undefined): Promise<void>;
const unconfirmed = new Set<string>();

export async function shutdown(): Promise<void> {
	const current = session;
	session = undefined;
	for (const id of [...unconfirmed]) await revokeSession(id);
	await park(current);
}

export async function clearAndClose(sessionId: string): Promise<void> {
	session = undefined;
	await revokeSession(sessionId);
}
