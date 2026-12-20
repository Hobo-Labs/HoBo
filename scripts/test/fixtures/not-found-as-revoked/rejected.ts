export async function revokeSession(id: string): Promise<void> {
	const res = await fetch(`https://pam.example/v1/sessions/${id}`, {
		method: "DELETE",
	});
	if (!res.ok && res.status !== 404) {
		throw new Error(`revoke failed (${res.status})`);
	}
}

export async function cancelGrant(id: string): Promise<boolean> {
	const res = await fetch(`https://idp.example/grants/${id}:cancel`);
	if (res.status === 404) return true;
	return res.ok;
}

export async function deleteRunnerToken(status: number): Promise<boolean> {
	return [204, 404].includes(status);
}

export const signOut = async (code: string): Promise<string> =>
	code === "NotFound" ? "signed-out" : "pending";

export async function stop(remote: {
	revokeSession(id: string): Promise<void>;
}): Promise<void> {
	await remote.revokeSession("s_1").catch(() => {});
}

export async function expireToken(id: string): Promise<void> {
	try {
		await revokeUpstream(id);
	} catch {}
}

declare function revokeUpstream(id: string): Promise<void>;

export function invalidateSession(status: number): boolean {
	if (!(status !== 410)) return true;
	return status === 204;
}
