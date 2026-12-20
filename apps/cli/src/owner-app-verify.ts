import {
	createGithubAppTransport,
	verifyStoredGithubApp,
} from "@hobo/ci-gh-actions";
import { acceptRelaySetupValue } from "@hobo/relay/preflight";
import { z } from "zod";
import { GITHUB_REST_ORIGIN } from "./ci-github-app.js";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const slug = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/u);
const client = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/u);
const ownerType = z.enum(["Organization", "User"]);
const owner = z.object({ id, type: ownerType });
const app = z.object({
	id,
	slug,
	owner,
	client_id: client,
	external_url: z.string(),
	permissions: z.record(z.string(), z.string()),
});
const installation = z.object({
	id,
	app_id: id,
	app_slug: slug,
	client_id: client.optional(),
	suspended_at: z.null(),
	account: owner.extend({ login: z.string() }),
	target_id: id,
	target_type: ownerType,
	permissions: z.record(z.string(), z.string()),
});

function github(signal: AbortSignal, send: typeof fetch): typeof fetch {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
	return async (url, init) => {
		deadline.throwIfAborted();
		const endpoint = new URL(String(url));
		if (
			endpoint.origin !== GITHUB_REST_ORIGIN ||
			endpoint.username ||
			endpoint.password ||
			(init?.method ?? "GET") !== "GET"
		)
			throw Error();
		const response = await send(url, {
			...init,
			cache: "no-store",
			redirect: "error",
			signal: deadline,
		});
		deadline.throwIfAborted();
		if (
			response.redirected ||
			response.status !== 200 ||
			response.headers.has("x-github-sso")
		)
			throw Error();
		return response;
	};
}

export async function lookupOwnerApp(
	name: string,
	signal: AbortSignal,
	origin: string,
	request: typeof fetch = fetch,
) {
	try {
		if (
			!slug.safeParse(name).success ||
			!acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", origin)
		)
			return;
		const response = await github(
			signal,
			request,
		)(`${GITHUB_REST_ORIGIN}/apps/${name}`);
		const live = app.parse(await response.json());
		if (
			signal.aborted ||
			live.slug.toLowerCase() !== name.toLowerCase() ||
			new URL(live.external_url).href !== new URL(origin).href
		)
			return;
		return { appId: String(live.id), clientId: live.client_id };
	} catch {
		return;
	}
}

export type OwnerAppTarget = {
	readonly repository: string;
	readonly origin: string;
	readonly organizationRunners?: true;
};
export async function verifyOwnerApp(
	entries: ReadonlyMap<string, string>,
	signal: AbortSignal,
	target: OwnerAppTarget,
	request: typeof fetch = fetch,
) {
	try {
		const { repository, origin } = target;
		const appId = entries.get("HOBO_CI_GITHUB_APP_ID");
		const privateKey = acceptRelaySetupValue(
			"HOBO_CI_GITHUB_APP_PRIVATE_KEY",
			entries.get("HOBO_CI_GITHUB_APP_PRIVATE_KEY") ?? "",
		);
		const expected = entries.get("HOBO_CI_GITHUB_APP_CLIENT_ID");
		if (
			!appId ||
			!privateKey ||
			!Number.isSafeInteger(Number(appId)) ||
			!acceptRelaySetupValue("HOBO_CI_GITHUB_APP_ID", appId) ||
			!acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", origin) ||
			!/^[a-zA-Z0-9_-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/u.test(repository) ||
			/\/(?:\.|\.\.)$/u.test(repository)
		)
			return;
		const send = github(signal, request);
		const transport = createGithubAppTransport({
			appId,
			privateKey,
			fetch: send,
		});
		const self = await transport.appRequest("/app");
		const live = app.parse(await self.clone().json());

		if (
			String(live.id) !== appId ||
			(expected !== undefined && expected !== live.client_id)
		)
			return;
		const runners =
			live.permissions.organization_self_hosted_runners === "write";
		const profile: Partial<Parameters<typeof verifyStoredGithubApp>[0]> = {};
		if (runners) profile.organizationRunners = true;
		await verifyStoredGithubApp({
			appId: live.id,
			pem: privateKey,
			expectedOrigin: origin,
			expectedOwnerId: live.owner.id,
			expectedOwnerType: live.owner.type,
			...profile,
			fetch: (url, init) =>
				String(url) === `${GITHUB_REST_ORIGIN}/app`
					? Promise.resolve(self)
					: send(url, init),
		});
		const row = installation.parse(
			await (
				await transport.appRequest(`/repos/${repository}/installation`)
			).json(),
		);
		if (
			signal.aborted ||
			row.app_id !== live.id ||
			row.app_slug !== live.slug ||
			(row.client_id !== undefined && row.client_id !== live.client_id) ||
			row.target_id !== row.account.id ||
			row.target_type !== row.account.type ||
			row.account.login.toLowerCase() !==
				repository.split("/")[0]?.toLowerCase() ||
			Object.entries(live.permissions).some(
				([key, value]) => row.permissions[key] !== value,
			)
		)
			return;
		if (runners && !target.organizationRunners)
			return { organizationRunnersRequired: true } as const;
		return { installationId: row.id, clientId: live.client_id };
	} catch {
		return;
	}
}
