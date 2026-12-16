import type { CredentialResolver } from "@hobo/cd-core";
import { ownerStore, ownerStoreSessionEnvironment } from "@hobo/ci";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	createBoundedFetchTransport,
	guardTransport,
	type TrustedVault,
} from "@hobo-labs/core";
import { z } from "zod";
import type { CdReleaseCommand } from "./cd-release-command.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";
import { createOwnerStoreSessions } from "./owner-store-session.js";

const sessionEntry = "HOBO_CD_OPERATOR_SESSION";
const session = z.strictObject({
	origin: z.string().max(2048),
	token: z
		.string()
		.max(8192)
		.regex(/^[!-~]+$/u),
});
export type CdReleaseClient = Readonly<{
	cwd: string;
	env: NodeJS.ProcessEnv;
	credentials?: CredentialResolver;
	fetch?: typeof fetch;
}>;
export function createCdOwnerSessions({
	cwd,
	env,
}: Pick<CdReleaseClient, "cwd" | "env">) {
	async function open(family: "ci" | "cd", vault: TrustedVault) {
		const settings = await ownerStoreSessionEnvironment({ cwd }, env);
		return ownerStore(family, vault, {
			cwd,
			env: ownerStoreEnvironment(settings),
			workloadOidc: env,
			noBrowser: true,
		});
	}
	return createOwnerStoreSessions({
		signIn: async ({ vault }) => ({
			kind: "owner",
			owner: await open("cd", vault),
		}),
		relayFolder: async ({ vault }) => (await open("ci", vault)).opened,
	});
}
async function ownerSession(client: CdReleaseClient) {
	const { cwd, env, credentials } = client;
	if (credentials)
		return (await credentials.resolve(`owner://${sessionEntry}`, "cd-operator"))
			.token;
	const sessions = createCdOwnerSessions({ cwd, env });
	try {
		const established = await sessions.establish(cwd, "cd");
		if (established.status !== "established") return;
		return (
			await sessions
				.credentials(cwd, "cd")
				.resolve(`owner://${sessionEntry}`, "cd-operator")
		).token;
	} finally {
		await sessions.close();
	}
}
export async function openCdReleaseSession(client: CdReleaseClient) {
	const material = await ownerSession(client);
	if (!material) return;
	const { origin, token } = session.parse(
		parseBudgetPolicyDocumentJson(material),
	);
	const endpoint = new URL(origin);
	if (
		endpoint.protocol !== "https:" ||
		endpoint.origin !== origin ||
		endpoint.username ||
		endpoint.password
	)
		return;
	const timeoutMs = 15000;
	const maxResponseBytes = 4 * 1024 * 1024;
	const send = guardTransport(
		createBoundedFetchTransport({
			fetchImpl: client.fetch ?? globalThis.fetch,
		}),
		{
			allowedHosts: [endpoint.hostname],
			allowedPorts: [endpoint.port || "443"],
			allowedPathPrefixes: [
				"/v1/cd/releases",
				"/v1/cd/plans/",
				"/v1/cd/operations/",
				"/v1/cd/actions/",
			],
			maxTimeoutMs: timeoutMs,
			maxResponseBytes,
		},
	);
	return (command: Extract<CdReleaseCommand, { kind: "action" | "read" }>) => {
		const path =
			command.kind === "read"
				? command.path
				: `/v1/cd/actions/${command.request.verb}`;
		return send({
			method: command.kind === "read" ? "GET" : "POST",
			url: origin + path,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
				...(command.kind === "action"
					? { "content-type": "application/json" }
					: undefined),
			},
			...(command.kind === "action"
				? { body: JSON.stringify(command.request) }
				: undefined),
			timeoutMs,
			maxResponseBytes,
		});
	};
}
