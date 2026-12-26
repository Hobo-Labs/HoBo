import { generateKeyPairSync, verify } from "node:crypto";
import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import { expect, it } from "vitest";
import {
	diagnoseOwnerApp,
	lookupOwnerApp,
	verifyOwnerApp,
} from "../src/owner-app-verify.js";

const target = { repository: "acme/project", origin: "https://ci.example.com" };
const signal = new AbortController().signal;
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const credentials = new Map([
	["HOBO_CI_GITHUB_APP_ID", "777"],
	[
		"HOBO_CI_GITHUB_APP_PRIVATE_KEY",
		privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	],
]);
const manifest = createGithubAppManifest({
	name: "example",
	relayUrl: target.origin,
	manifestCallbackUrl: `${target.origin}/callback`,
	installationCallbackUrl: `${target.origin}/install`,
});
const registration = {
	id: 777,
	slug: "example-app",
	client_id: "IvTest",
	external_url: target.origin,
	owner: { id: 90, type: "User", login: "maintainer" },
	events: manifest.defaultEvents,
	permissions: manifest.defaultPermissions,
};
const hook = {
	content_type: "json",
	insecure_ssl: "0",
	url: `${target.origin}/ci/github/webhooks`,
};
const installed = {
	id: 10,
	app_id: 777,
	app_slug: registration.slug,
	suspended_at: null,
	target_type: "Organization",
	target_id: 88,
	account: { id: 88, type: "Organization", login: "acme" },
	permissions: registration.permissions,
};
function fixture(app = registration, installation = installed, config = hook) {
	const routes: string[] = [];
	const request: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe("https://api.github.com");
		expect(init?.redirect).toBe("error");
		expect(init?.cache).toBe("no-store");
		expect(init?.method ?? "GET").toBe("GET");
		routes.push(url.pathname);
		const auth = new Headers(init?.headers).get("authorization");
		if (url.pathname === "/apps/example-app") {
			expect(auth).toBeNull();
			return Response.json(app);
		}
		const [header, payload, signature] = auth?.slice(7).split(".") ?? [];
		if (!header || !payload || !signature) throw Error();
		expect(
			verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				publicKey,
				Buffer.from(signature, "base64url"),
			),
		).toBe(true);
		expect(
			JSON.parse(Buffer.from(payload, "base64url").toString()),
		).toMatchObject({ iss: "777" });
		if (url.pathname === "/app") return Response.json(app);
		if (url.pathname === "/app/hook/config") return Response.json(config);
		if (url.pathname === "/repos/acme/project/installation")
			return Response.json(installation);
		throw Error();
	};
	return { routes, request };
}

it("discovers public identifiers only for the selected slug and origin", async () => {
	const { request, routes } = fixture();
	expect(
		await lookupOwnerApp("example-app", signal, target.origin, request),
	).toEqual({
		appId: "777",
		clientId: "IvTest",
		ownerLogin: "maintainer",
		ownerType: "User",
	});
	expect(
		await lookupOwnerApp(
			"example-app",
			signal,
			"https://other.example.com",
			request,
		),
	).toEqual({
		problem: "homepage",
		ownerLogin: "maintainer",
		ownerType: "User",
	});
	expect(
		await lookupOwnerApp("../app", signal, target.origin, request),
	).toEqual({ problem: "identity" });
	expect(routes).toEqual(["/apps/example-app", "/apps/example-app"]);
});
it("checks the signed identity, manifest, hook and installation before returning the client ID", async () => {
	const { request, routes } = fixture();
	expect(await verifyOwnerApp(credentials, signal, target, request)).toEqual({
		installationId: 10,
		clientId: "IvTest",
	});
	expect(routes).toEqual([
		"/app",
		"/app/hook/config",
		"/repos/acme/project/installation",
	]);
});
it("requires explicit consent for the exact organization runners profile", async () => {
	const permissions = {
		...registration.permissions,
		organization_self_hosted_runners: "write",
	};
	const { request } = fixture(
		{ ...registration, permissions },
		{ ...installed, permissions },
	);
	expect(await verifyOwnerApp(credentials, signal, target, request)).toEqual({
		organizationRunnersRequired: true,
	});
	expect(
		await verifyOwnerApp(
			credentials,
			signal,
			{ ...target, organizationRunners: true },
			request,
		),
	).toEqual({ installationId: 10, clientId: "IvTest" });
});
it("does not wait for an installation to accept the optional billing reads", async () => {
	const permissions = {
		...registration.permissions,
		organization_administration: "read",
		organization_plan: "read",
	};
	const { request } = fixture({ ...registration, permissions });
	expect(await verifyOwnerApp(credentials, signal, target, request)).toEqual({
		installationId: 10,
		clientId: "IvTest",
	});
	for (const drift of [
		{ actions: "read" },
		{ organization_administration: "write" },
	]) {
		const drifted = fixture(
			{ ...registration, permissions },
			{ ...installed, permissions: { ...permissions, ...drift } },
		);
		expect(
			await verifyOwnerApp(credentials, signal, target, drifted.request),
		).toBeUndefined();
	}
});
it("rejects mismatched identities, webhook destinations and incomplete installation grants", async () => {
	const wrong = new Map(credentials).set(
		"HOBO_CI_GITHUB_APP_CLIENT_ID",
		"wrong",
	);
	expect(
		await verifyOwnerApp(wrong, signal, target, fixture().request),
	).toBeUndefined();
	for (const { request } of [
		fixture({ ...registration, id: 90 }),
		fixture({ ...registration, external_url: "https://other.example.com" }),
		fixture(registration, { ...installed, target_id: 12 }),
		fixture(registration, { ...installed, app_id: 20 }),
		fixture(registration, { ...installed, permissions: {} }),
		fixture(registration, installed, {
			...hook,
			url: `${target.origin}/wrong`,
		}),
	])
		expect(
			await verifyOwnerApp(credentials, signal, target, request),
		).toBeUndefined();
});
it("rejects suspension and avoids sending a request for cancelled or malformed input", async () => {
	const { request, routes } = fixture();
	expect(
		await verifyOwnerApp(credentials, signal, target, async (url, init) =>
			String(url).endsWith("/installation")
				? Response.json({ ...installed, suspended_at: "2026-01-01" })
				: request(url, init),
		),
	).toBeUndefined();
	expect(routes).toEqual(["/app", "/app/hook/config"]);
	expect(
		await verifyOwnerApp(credentials, AbortSignal.abort(), target, request),
	).toBeUndefined();
	expect(
		await verifyOwnerApp(
			credentials,
			signal,
			{ ...target, repository: "acme/.." },
			request,
		),
	).toBeUndefined();
	expect(routes).toHaveLength(2);
});

const repoPath = "/repos/acme/project/installation";
function routesWith(routes: Record<string, () => Response>) {
	const base = fixture();
	const visited: string[] = [];
	const request: typeof fetch = async (url, init) => {
		const path = new URL(String(url)).pathname;
		visited.push(path);
		const route = routes[path];
		if (!route) return base.request(url, init);
		if (path === "/users/acme") expect(init?.headers).toBeUndefined();
		else
			expect(
				new Headers(init?.headers).get("authorization")?.startsWith("Bearer "),
			).toBe(true);
		return route();
	};
	return { request, visited };
}

it.each([
	["/app", 401, "key"],
	["/app", 403, "authorize"],
	["/app", 429, "transient"],
	["/app/hook/config", 404, "configuration"],
	["/app/hook/config", 503, "transient"],
	[repoPath, 403, "authorize"],
	[repoPath, 502, "transient"],
] as const)("classifies %s status %i as %s", async (path, status, problem) => {
	const { request } = routesWith({
		[path]: () => new Response("private", { status }),
	});
	expect(await diagnoseOwnerApp(credentials, signal, target, request)).toEqual({
		problem,
	});
});

it("never proposes rotation on transient failures or failed identity checks", async () => {
	for (const [problem, reply] of [
		[
			"transient",
			() =>
				new Response(null, {
					status: 403,
					headers: { "x-ratelimit-remaining": "0" },
				}),
		],
		[
			"transient",
			() => {
				throw Error("provider details");
			},
		],
		[
			"authorize",
			() =>
				Response.json(registration, {
					headers: { "x-github-sso": "required" },
				}),
		],
		["identity", () => Response.json({ ...registration, id: 222 })],
		["configuration", () => Response.json({ ...registration, events: [] })],
		["unknown", () => Response.json({})],
	] as const) {
		const { request } = routesWith({ "/app": reply });
		expect(
			await diagnoseOwnerApp(credentials, signal, target, request),
		).toEqual({ problem });
	}
});
it.each(["Organization", "User"])(
	"distinguishes a missing %s installation from denied repository access",
	async (type) => {
		const account = { ...installed.account, type };
		const row = { ...installed, account, target_type: type };
		const path =
			type === "Organization"
				? "/orgs/acme/installation"
				: "/users/acme/installation";
		for (const [problem, result] of [
			["install", () => new Response(null, { status: 404 })],
			["authorize", () => Response.json(row)],
			[
				"suspended",
				() => Response.json({ ...row, suspended_at: "2026-01-01" }),
			],
			["identity", () => Response.json({ ...row, app_id: 1 })],
			["transient", () => new Response(null, { status: 503 })],
		] as const) {
			const { request, visited } = routesWith({
				[repoPath]: () => new Response(null, { status: 404 }),
				"/users/acme": () => Response.json(account),
				[path]: result,
			});
			expect(
				await diagnoseOwnerApp(credentials, signal, target, request),
			).toEqual({ problem });
			expect(visited).toEqual([
				"/app",
				"/app/hook/config",
				repoPath,
				"/users/acme",
				path,
			]);
		}
	},
);
it("does not misclassify account lookup failure or cancellation as missing installation", async () => {
	const { request } = routesWith({
		[repoPath]: () => new Response(null, { status: 404 }),
		"/users/acme": () => new Response(null, { status: 404 }),
	});
	expect(await diagnoseOwnerApp(credentials, signal, target, request)).toEqual({
		problem: "unknown",
	});
	const controller = new AbortController();
	const { request: cancel, visited } = routesWith({
		[repoPath]: () => {
			controller.abort();
			return new Response(null, { status: 404 });
		},
	});
	await expect(
		diagnoseOwnerApp(credentials, controller.signal, target, cancel),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(visited.at(-1)).toBe(repoPath);
});
it("requires the configured App slug and complete unsuspended access", async () => {
	expect(
		await diagnoseOwnerApp(
			credentials,
			signal,
			{ ...target, project: "other" },
			fixture().request,
		),
	).toEqual({ problem: "identity" });
	for (const [problem, row] of [
		["authorize", { ...installed, permissions: {} }],
		["suspended", { ...installed, suspended_at: "2026-01-01" }],
		["identity", { ...installed, target_type: "User" }],
	] as const) {
		const { request } = routesWith({ [repoPath]: () => Response.json(row) });
		expect(
			await diagnoseOwnerApp(credentials, signal, target, request),
		).toEqual({ problem });
	}
});

it.each([
	[404, "registration"],
	[403, "visibility"],
	[429, "transient"],
	[503, "transient"],
] as const)(
	"preserves the public registration failure for HTTP %i",
	async (status, problem) => {
		expect(
			await lookupOwnerApp(
				"example-app",
				signal,
				target.origin,
				async () => new Response(null, { status }),
			),
		).toEqual({ problem });
	},
);
it("does not trust identifiers or links from a different registration", async () => {
	const { request } = fixture({ ...registration, slug: "other" });
	expect(
		await lookupOwnerApp("example-app", signal, target.origin, request),
	).toEqual({ problem: "identity" });
});
