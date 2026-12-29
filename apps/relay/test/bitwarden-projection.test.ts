import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { checkRelayMcp } from "@hobo/ci-gh-actions";
import { type JWTPayload, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
	type BitwardenBinding,
	bitwardenAudience,
} from "../platform/bitwarden-binding.js";
import { createBitwardenProjection } from "../platform/bitwarden-projection.js";
import {
	createRelayRuntimeConfigLoader,
	relayConfigSourceFromEnv,
} from "../platform/relay-runtime-config.js";
import {
	ORIGIN,
	openStatelessRelay,
	relayEntries,
} from "./stateless-harness.js";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const binding: BitwardenBinding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.com",
	vercelTeamId: "team_123",
	vercelTeamSlug: "acme",
	vercelProjectId: "prj_X",
	vercelProjectName: "my-app",
	environment: "production",
};
const deploymentId = "dpl_123";
const issuer = "https://oidc.vercel.com/acme";
const audience = bitwardenAudience(binding);
const entries = relayEntries(Date.now(), randomBytes(32).toString("base64url"));

async function request(claims: JWTPayload = {}, key = keys.privateKey) {
	const now = Math.floor(Date.now() / 1000);
	const token = await new SignJWT({
		iss: issuer,
		aud: audience,
		sub: "owner:acme:project:my-app:environment:production",
		iat: now,
		nbf: now,
		exp: now + 7200,
		jti: randomUUID(),
		owner: "acme",
		owner_id: "team_123",
		project: "my-app",
		project_id: "prj_X",
		environment: "production",
		deployment_id: deploymentId,
		...claims,
	})
		.setProtectedHeader({ alg: "RS256", kid: "test" })
		.sign(key);
	return new Request(audience, {
		headers: { Authorization: `Bearer ${token}` },
	});
}

function fixture() {
	const read = vi.fn(
		async (): Promise<Record<string, string>> => ({
			...entries,
			BWS_ACCESS_TOKEN: "omitted",
			VERCEL_TOKEN: "omitted",
		}),
	);
	const controller = new AbortController();
	const handle = createBitwardenProjection({
		binding,
		deploymentId,
		read,
		jwks: async () => ({
			keys: [
				{
					...keys.publicKey.export({ format: "jwk" }),
					kid: "test",
					alg: "RS256",
					use: "sig",
				},
			],
		}),
		signal: controller.signal,
	});
	return { handle, read, controller };
}

describe("Bitwarden projection", () => {
	it("checks the signed workload, projects runtime keys only and reads afresh", async () => {
		const { handle, read } = fixture();
		const reply = await handle(await request());
		expect(reply.status).toBe(200);
		expect(reply.headers.get("cache-control")).toContain("no-store");
		expect(await reply.json()).toEqual({ entries });
		read.mockRejectedValueOnce(new Error("sensitive"));
		const failed = await handle(await request());
		expect(failed.status).toBe(503);
		expect(await failed.text()).toBe("");
		read.mockResolvedValueOnce({ HOBO_CI_PUBLIC_URL: "invalid" });
		expect((await handle(await request())).status).toBe(503);
		expect(read).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ iss: "https://oidc.vercel.com" },
		{ aud: "https://vercel.com/acme" },
		{ aud: [audience] },
		{ sub: "other" },
		{ project: "other" },
		{ project_id: "prj_Y" },
		{ owner: "other" },
		{ owner_id: "team_456" },
		{ environment: "preview" },
		{ deployment_id: "dpl_other" },
		{ deployment_id: null },
		{ exp: 1 },
		{ exp: 4102444800 },
		{ nbf: 4102444800 },
		{ iat: 4102444800 },
		{ jti: "" },
	])("refuses a signed claim mismatch %j", async (claims) => {
		const { handle, read } = fixture();
		const reply = await handle(await request(claims));
		expect(reply.status).toBe(403);
		expect(await reply.text()).toBe("");
		expect(read).not.toHaveBeenCalled();
	});

	it("blocks forged signatures, invalid routes and absent grants before vault access", async () => {
		const { handle, read } = fixture();
		expect((await handle(new Request(audience))).status).toBe(401);
		expect((await handle(new Request(`${audience}?key=other`))).status).toBe(
			404,
		);
		expect(
			(await handle(new Request(audience, { method: "POST" }))).status,
		).toBe(404);
		const forged = generateKeyPairSync("rsa", { modulusLength: 2048 });
		expect((await handle(await request({}, forged.privateKey))).status).toBe(
			403,
		);
		expect(read).not.toHaveBeenCalled();
	});
	it("refuses an HS256 token keyed with the published RSA key (HOBO-1210)", async () => {
		const { handle, read } = fixture();
		const valid = await request();
		const [, payload = ""] = (valid.headers.get("authorization") ?? "")
			.slice(7)
			.split(".");
		const header = Buffer.from(
			JSON.stringify({ alg: "HS256", kid: "test" }),
		).toString("base64url");
		const secret = JSON.stringify(keys.publicKey.export({ format: "jwk" }));
		const signature = createHmac("sha256", secret)
			.update(`${header}.${payload}`)
			.digest("base64url");
		const confused = new Request(audience, {
			headers: { Authorization: `Bearer ${header}.${payload}.${signature}` },
		});
		expect((await handle(confused)).status).toBe(403);
		expect(read).not.toHaveBeenCalled();
	});
	it("admits only one concurrent use per signed identifier", async () => {
		const { handle, read } = fixture();
		const req = await request();
		const replies = await Promise.all([handle(req), handle(req)]);
		expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
		expect(read).toHaveBeenCalledTimes(1);
	});
	it("withdraws access during a pending read", async () => {
		const { handle, read, controller } = fixture();
		read.mockImplementationOnce(async () => {
			controller.abort();
			return entries;
		});
		expect((await handle(await request())).status).toBe(503);
		expect((await handle(await request())).status).toBe(503);
		expect(read).toHaveBeenCalledTimes(1);
	});
});

function projectedSource(handle: ReturnType<typeof fixture>["handle"]) {
	return relayConfigSourceFromEnv(
		{ VERCEL_ENV: "production", VERCEL_PROJECT_ID: binding.vercelProjectId },
		{
			bundled: () => binding,
			workloadJwt: async ({ audience, jti }) => {
				const signed = await request({ aud: audience, jti });
				return signed.headers.get("authorization")?.slice(7) ?? "";
			},
			fetch: async (url, init) => handle(new Request(url, init)),
		},
	);
}

it("reads an authorized deployment through both adapters and stops on revocation", async () => {
	const { handle, controller, read } = fixture();
	const loader = createRelayRuntimeConfigLoader({
		source: projectedSource(handle),
	});
	expect((await loader.load()).HOBO_CI_PUBLIC_URL).toBe(
		entries.HOBO_CI_PUBLIC_URL,
	);
	controller.abort();
	await expect(loader.load()).rejects.toThrow("projection unavailable");
	expect(read).toHaveBeenCalledTimes(1);
});

it("qualifies read-only MCP with a projected configuration and withdraws readiness on revocation", async () => {
	const { handle, controller, read } = fixture();
	const reader = randomBytes(32).toString("base64url");
	const h = await openStatelessRelay({
		environment: "production",
		configSource(settings) {
			const credential = (secret: string, scopes: string[]) => ({
				accountId: settings.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
				installationIds: [10],
				tokenSha256: createHash("sha256").update(secret).digest("hex"),
				scopes,
			});
			read.mockResolvedValue({
				...settings,
				HOBO_CI_CONTROL_TOKENS_JSON: JSON.stringify({
					tokens: [
						credential(settings.HOBO_CI_ONBOARDING_CONTROL_TOKEN, [
							"policy:read",
							"policy:write",
							"repositories:write",
						]),
						credential(reader, ["policy:read"]),
					],
				}),
			});
			return projectedSource(handle);
		},
	});
	const ready = async () =>
		(await h.relay.handle(new Request(`${ORIGIN}/readyz`))).status;
	try {
		const target = {
			origin: ORIGIN,
			fetch: (url, init) => h.relay.handle(new Request(url, init)),
		} satisfies Parameters<typeof checkRelayMcp>[0];
		expect(await ready()).toBe(200);
		expect(await checkRelayMcp(target)).toBe("authentication-required");
		expect(await checkRelayMcp({ ...target, accountBearer: reader })).toBe(
			"ready-stateless",
		);
		const denied = await h.relay.handle(
			new Request(`${ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					accept: "application/json, text/event-stream",
					"content-type": "application/json",
					authorization: `Bearer ${reader}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "retry_quarantined_webhook",
						arguments: { deliveryId: "fixture" },
					},
				}),
			}),
		);
		const reply = await denied.text();
		expect(reply).toContain('"isError":true');
		expect(reply).toContain("account scope required: operations:write");
		const reads = read.mock.calls.length;
		expect(reads).toBeGreaterThan(0);
		controller.abort();
		expect(await ready()).toBe(503);
		expect(read).toHaveBeenCalledTimes(reads);
	} finally {
		await h.relay.close();
	}
});
