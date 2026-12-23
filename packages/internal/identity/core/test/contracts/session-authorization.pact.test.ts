import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromJson, toJson } from "@bufbuild/protobuf";
import { Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EndUserSessionGrantSchema } from "../../src/_generated/session_authorization_pb.js";
import {
	authorizeSession,
	type SessionGrant,
	type SessionRequest,
} from "../../src/session-authorization.js";

const NOW = Date.UTC(2026, 11, 1, 12);

const binding = {
	issuer: "https://identity.example",
	audience: "hobo-cd",
	relay: "https://relay.example",
	tenant: "acme",
	project: "shop",
	owner: "ops@acme",
	actor: { kind: "user", id: "ops@acme" },
	version: 1,
};

const request: SessionRequest = {
	...binding,
	handle: "session-1",
	port: "cd",
	resource: "shop",
	verb: "promote",
};

const grant = {
	...binding,
	expiresAtMs: NOW + 60_000,
	revoked: false,
	scope: [{ port: "cd", resource: "shop", verbs: ["promote"] }],
};

const { expiresAtMs: _expiry, ...withoutExpiry } = grant;

const cases = [
	["a current grant in scope", grant, "authorized"],
	[
		"a grant with members the contract does not name",
		{
			...grant,
			actor: { ...grant.actor, displayName: "Ops" },
			session: "extra",
		},
		"authorized",
	],
	[
		"a user grant with no delegation",
		{ ...grant, delegation: null },
		"authorized",
	],
	[
		"a grant encoded from its protobuf message",
		toJson(
			EndUserSessionGrantSchema,
			fromJson(EndUserSessionGrantSchema, grant),
		) as typeof grant,
		"authorized",
	],
	[
		"a grant whose protobuf JSON omits an empty verb list",
		{ ...grant, scope: [{ port: "cd", resource: "old" }, ...grant.scope] },
		"authorized",
	],
	["a revoked grant", { ...grant, revoked: true }, "denied"],
	["a grant at its expiry", { ...grant, expiresAtMs: NOW }, "denied"],
	["a grant with no expiry", withoutExpiry, "denied"],
	["a grant for another tenant", { ...grant, tenant: "other" }, "denied"],
	["a superseded grant version", { ...grant, version: 2 }, "denied"],
	[
		"a grant whose scope lacks the verb",
		{ ...grant, scope: [{ ...grant.scope[0], verbs: ["read"] }] },
		"denied",
	],
	[
		"a grant naming another user",
		{ ...grant, actor: { kind: "user", id: "intern@acme" } },
		"denied",
	],
	[
		"a grant of unknown actor kind",
		{ ...grant, actor: { kind: "guest", id: "ops@acme" } },
		"denied",
	],
] as const;

describe("hobo.identity.v1 session authorization consumer contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "session-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));

	it.each(cases)("decides %s as contracted", async (name, answer, decision) => {
		await new Pact({
			consumer: "HoboSessionAuthorizer",
			provider: "HoboSessionAuthority",
			dir,
			logLevel: "error",
		})
			.addSynchronousInteraction(`verify a session handle with ${name}`)
			.given(`the authority holds ${name}`)
			.withRequest((message) =>
				message.withJSONContent({ handle: request.handle }),
			)
			.withResponse((message) => message.withJSONContent(answer))
			.executeTest(async (message) => {
				const verify = async (handle: string): Promise<SessionGrant> => {
					expect({ handle }).toEqual(
						JSON.parse(String(message.Request.content)),
					);
					return JSON.parse(String(message.Response[0]?.content));
				};
				expect(await authorizeSession(request, { verify }, () => NOW)).toBe(
					decision,
				);
			});
	});

	it("ignores members the contract does not name, whatever they hold", async () => {
		const version = NOW;
		const actor = { ...grant.actor, delegatedBy: undefined };
		const verify = async () => ({
			...grant,
			version,
			actor,
			delegation: undefined,
			issuedAt: new Date(NOW),
		});
		expect(
			await authorizeSession(
				{ ...request, version, actor },
				{ verify },
				() => NOW,
			),
		).toBe("authorized");
	});

	it("refuses a user who presents or holds a grant for another owner", async () => {
		const actor = { kind: "user", id: "intern@acme" };
		for (const held of [grant, { ...grant, actor }]) {
			const verify = async () => held;
			expect(
				await authorizeSession({ ...request, actor }, { verify }, () => NOW),
			).toBe("denied");
		}
	});

	it("generates one v4 Pact holding every interaction", async () => {
		const files = await readdir(dir);
		expect(files).toHaveLength(1);
		const generated = JSON.parse(
			await readFile(join(dir, files[0] ?? ""), "utf8"),
		);
		expect(generated.metadata.pactSpecification.version).toBe("4.0");
		expect(generated.interactions).toHaveLength(cases.length);
	});
});
