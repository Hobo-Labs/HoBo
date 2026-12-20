import { generateKeyPairSync, verify } from "node:crypto";
import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import { expect, it } from "vitest";
import { lookupOwnerApp, verifyOwnerApp } from "../src/owner-app-verify.js";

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
	owner: { id: 90, type: "User" },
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
	).toEqual({ appId: "777", clientId: "IvTest" });
	expect(
		await lookupOwnerApp(
			"example-app",
			signal,
			"https://other.example.com",
			request,
		),
	).toBeUndefined();
	expect(
		await lookupOwnerApp("../app", signal, target.origin, request),
	).toBeUndefined();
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
