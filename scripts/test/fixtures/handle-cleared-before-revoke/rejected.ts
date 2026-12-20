interface Runtime {
	revoke(): Promise<void>;
}
interface Held {
	readonly runtime: Runtime;
}
declare function exchange(path: string, token: string): Promise<number>;

let session: Held | undefined;
let cached: { token: string } | undefined;
const leases = new Map<string, Held>();

export async function end(): Promise<void> {
	const held = session;
	session = undefined;
	await held?.runtime.revoke();
}

export async function revoke(): Promise<void> {
	const held = cached;
	cached = undefined;
	if (held === undefined) return;
	await exchange("/api/v1/auth/token/revoke", held.token);
}

export async function release(id: string): Promise<void> {
	const held = leases.get(id);
	leases.delete(id);
	await held?.runtime.revoke();
}

export class Writer {
	private held: Held | undefined;

	async close(): Promise<void> {
		try {
			await this.held?.runtime.revoke();
		} finally {
			this.held = undefined;
		}
	}
}

export async function closeCurrent(): Promise<void> {
	const current = session;
	try {
		await current?.runtime.revoke();
	} finally {
		session = undefined;
	}
}
