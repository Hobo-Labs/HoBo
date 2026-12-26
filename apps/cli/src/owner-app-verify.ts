import {
	createGithubAppTransport,
	isOptionalGithubAppGrant,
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
	suspended_at: z.string().min(1).nullable(),
	account: owner.extend({ login: z.string() }),
	target_id: id,
	target_type: ownerType,
	permissions: z.record(z.string(), z.string()),
});

export type OwnerAppProblem =
	| "key"
	| "install"
	| "authorize"
	| "suspended"
	| "configuration"
	| "transient"
	| "identity"
	| "unknown";

class AppCheckError extends Error {
	readonly problem: OwnerAppProblem;
	constructor(problem: OwnerAppProblem) {
		super(problem);
		this.problem = problem;
	}
}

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
			throw new AppCheckError("identity");
		let response: Response;
		try {
			response = await send(url, {
				...init,
				cache: "no-store",
				redirect: "error",
				signal: deadline,
			});
			deadline.throwIfAborted();
		} catch {
			throw new AppCheckError("transient");
		}
		const { status, headers } = response;
		if (response.redirected) throw new AppCheckError("identity");
		if (
			status === 429 ||
			status === 408 ||
			status >= 500 ||
			(status === 403 &&
				(headers.has("retry-after") ||
					headers.get("x-ratelimit-remaining") === "0"))
		)
			throw new AppCheckError("transient");
		if (status === 403 || headers.has("x-github-sso"))
			throw new AppCheckError("authorize");
		if (status === 401)
			throw new AppCheckError(
				endpoint.pathname === "/app" ? "key" : "authorize",
			);
		if (
			status !== 200 &&
			!(status === 404 && endpoint.pathname.startsWith("/apps/")) &&
			!(status === 404 && endpoint.pathname.endsWith("/installation"))
		)
			throw new AppCheckError(
				endpoint.pathname === "/app/hook/config" && status === 404
					? "configuration"
					: "unknown",
			);
		return response;
	};
}

const account = owner.extend({ login: slug });
type LiveApp = z.infer<typeof app>;

function inspectInstallation(
	row: z.infer<typeof installation>,
	live: LiveApp,
	login: string,
) {
	if (
		row.app_id !== live.id ||
		row.app_slug !== live.slug ||
		(row.client_id !== undefined && row.client_id !== live.client_id) ||
		row.target_id !== row.account.id ||
		row.target_type !== row.account.type ||
		row.account.login.toLowerCase() !== login.toLowerCase()
	)
		throw new AppCheckError("identity");
	if (row.suspended_at !== null) throw new AppCheckError("suspended");
	if (
		Object.entries(live.permissions).some(
			([key, value]) =>
				row.permissions[key] !== value &&
				(row.permissions[key] !== undefined ||
					!isOptionalGithubAppGrant([key, value])),
		)
	)
		throw new AppCheckError("authorize");
}

function installationProbe(
	send: typeof fetch,
	login: string,
	repository: string,
	live: LiveApp,
): typeof fetch {
	return async (url, init) => {
		const result = await send(url, init);
		if (
			result.status !== 404 ||
			String(url) !== `${GITHUB_REST_ORIGIN}/repos/${repository}/installation`
		)
			return result;
		const accountResponse = await send(`${GITHUB_REST_ORIGIN}/users/${login}`);
		const found = account.parse(await accountResponse.json());
		if (found.login.toLowerCase() !== login.toLowerCase())
			throw new AppCheckError("identity");
		const path = found.type === "Organization" ? "orgs" : "users";
		const scoped = await send(
			`${GITHUB_REST_ORIGIN}/${path}/${login}/installation`,
			init,
		);
		if (scoped.status === 404) throw new AppCheckError("install");
		const row = installation.parse(await scoped.json());
		if (row.target_id !== found.id || row.target_type !== found.type)
			throw new AppCheckError("identity");
		inspectInstallation(row, live, login);
		throw new AppCheckError("authorize");
	};
}

export type RegistrationFailure =
	| {
			problem:
				| "identity"
				| "transient"
				| "registration"
				| "visibility"
				| "unknown";
	  }
	| { problem: "homepage"; ownerLogin: string; ownerType: string };

export async function lookupOwnerApp(
	name: string,
	signal: AbortSignal,
	origin: string,
	request: typeof fetch = fetch,
) {
	if (
		!slug.safeParse(name).success ||
		!acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", origin)
	)
		return { problem: "identity" } as const;
	try {
		const response = await github(
			signal,
			request,
		)(`${GITHUB_REST_ORIGIN}/apps/${name}`);
		if (response.status === 404) return { problem: "registration" } as const;
		const live = app.extend({ owner: account }).parse(await response.json());
		signal.throwIfAborted();
		if (live.slug.toLowerCase() !== name.toLowerCase())
			return { problem: "identity" } as const;
		const registration = {
			ownerLogin: live.owner.login,
			ownerType: live.owner.type,
		};
		if (URL.parse(live.external_url)?.href !== new URL(origin).href)
			return { problem: "homepage", ...registration } as const;
		return {
			appId: String(live.id),
			clientId: live.client_id,
			...registration,
		};
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof AppCheckError) {
			if (error.problem === "authorize")
				return { problem: "visibility" } as const;
			if (error.problem === "identity") return { problem: "identity" } as const;
			if (error.problem === "transient")
				return { problem: "transient" } as const;
		}
		return { problem: "unknown" } as const;
	}
}

export type OwnerAppTarget = {
	readonly repository: string;
	readonly project?: string;
	readonly origin: string;
	readonly organizationRunners?: true;
};
export async function diagnoseOwnerApp(
	entries: ReadonlyMap<string, string>,
	signal: AbortSignal,
	target: OwnerAppTarget,
	request: typeof fetch = fetch,
): Promise<
	| { problem: OwnerAppProblem }
	| { organizationRunnersRequired: true }
	| { installationId: number; clientId: string }
> {
	let stage: OwnerAppProblem = "unknown";
	try {
		signal.throwIfAborted();
		const { repository, origin } = target;
		const login = repository.split("/")[0];
		const appId = entries.get("HOBO_CI_GITHUB_APP_ID");
		const privateKey = acceptRelaySetupValue(
			"HOBO_CI_GITHUB_APP_PRIVATE_KEY",
			entries.get("HOBO_CI_GITHUB_APP_PRIVATE_KEY") ?? "",
		);
		const expected = entries.get("HOBO_CI_GITHUB_APP_CLIENT_ID");
		if (
			!appId ||
			!login ||
			!Number.isSafeInteger(Number(appId)) ||
			!acceptRelaySetupValue("HOBO_CI_GITHUB_APP_ID", appId) ||
			!acceptRelaySetupValue("HOBO_CI_PUBLIC_URL", origin) ||
			!/^[a-zA-Z0-9_-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/u.test(repository) ||
			/\/(?:\.|\.\.)$/u.test(repository)
		)
			return { problem: "identity" } as const;
		if (!privateKey) return { problem: "key" } as const;
		const send = github(signal, request);
		const transport = createGithubAppTransport({
			appId,
			privateKey,
			fetch: send,
		});
		stage = "key";
		const self = await transport.appRequest("/app");
		stage = "unknown";
		const live = app.parse(await self.clone().json());

		if (
			String(live.id) !== appId ||
			(target.project !== undefined &&
				live.slug.toLowerCase() !== target.project.toLowerCase()) ||
			(expected !== undefined && expected !== live.client_id)
		)
			return { problem: "identity" } as const;
		const runners =
			live.permissions.organization_self_hosted_runners === "write";
		const profile: Partial<Parameters<typeof verifyStoredGithubApp>[0]> = {};
		if (runners) profile.organizationRunners = true;
		stage = "configuration";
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
		stage = "unknown";
		const scoped = createGithubAppTransport({
			appId,
			privateKey,
			fetch: installationProbe(send, login, repository, live),
		});
		const row = installation.parse(
			await (
				await scoped.appRequest(`/repos/${repository}/installation`)
			).json(),
		);
		signal.throwIfAborted();
		inspectInstallation(row, live, login);
		if (runners && !target.organizationRunners)
			return { organizationRunnersRequired: true } as const;
		return { installationId: row.id, clientId: live.client_id };
	} catch (error) {
		signal.throwIfAborted();
		return { problem: error instanceof AppCheckError ? error.problem : stage };
	}
}

export async function verifyOwnerApp(
	...args: Parameters<typeof diagnoseOwnerApp>
) {
	const result = await diagnoseOwnerApp(...args).catch(() => undefined);
	return result && !("problem" in result) ? result : undefined;
}
