import type { CredentialResolver } from "@hobo/cd-core";
import { parseGithubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import { createCdOwnerSessions } from "./cd-release-session.js";
import {
	OWNER_CREDENTIAL_SCHEME,
	type OwnerStoreSessions,
	OwnerStoreSignOutUnconfirmed,
} from "./owner-store-session.js";

const INSTALLATION_TOKEN_REUSE_MS = 60_000;
const SIGN_IN_RETRY_MS = 10_000;

export type LazyOwnerCredentials = Readonly<{
	credentials: CredentialResolver;
	close(warn?: (line: string) => void): Promise<void>;
}>;

export function lazyOwnerCredentials(
	client: Readonly<{ cwd: string; env: NodeJS.ProcessEnv }>,
	options: Readonly<{
		sessions?: Pick<
			OwnerStoreSessions,
			"establish" | "status" | "credentials" | "close"
		>;
		now?: () => number;
	}> = {},
): LazyOwnerCredentials {
	const { cwd } = client;
	const now = options.now ?? Date.now;
	const sessions = options.sessions ?? createCdOwnerSessions(client);
	const minted = new Map<string, { token: string; until: number }>();
	let opening: Promise<void> | undefined;
	let retryAt = 0;
	async function signIn() {
		const { status } = await sessions.establish(cwd, "cd");
		if (status !== "established") retryAt = now() + SIGN_IN_RETRY_MS;
	}
	return {
		credentials: {
			async resolve(ref, scope) {
				const key = JSON.stringify([ref, scope]);
				const reusable = minted.get(key);
				if (reusable && reusable.until > now())
					return { token: reusable.token };
				const installation = parseGithubAppInstallationRef(ref) !== undefined;
				if (
					(installation || ref.startsWith(OWNER_CREDENTIAL_SCHEME)) &&
					!sessions.status(cwd, "cd").established &&
					now() >= retryAt
				) {
					opening ??= signIn().finally(() => {
						opening = undefined;
					});
					await opening;
				}
				const resolved = await sessions
					.credentials(cwd, "cd")
					.resolve(ref, scope);
				if (resolved.token && installation)
					minted.set(key, {
						token: resolved.token,
						until: now() + INSTALLATION_TOKEN_REUSE_MS,
					});
				return resolved;
			},
		},
		async close(warn = (line) => console.error(line)) {
			minted.clear();
			await sessions.close().catch((error) => {
				warn(
					error instanceof OwnerStoreSignOutUnconfirmed
						? error.message
						: "the owner's store session did not close",
				);
			});
		},
	};
}
