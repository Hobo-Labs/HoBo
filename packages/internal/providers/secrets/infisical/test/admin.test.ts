import { readFileSync } from "node:fs";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { createInfisicalAdmin, InfisicalError } from "../src/index.js";

const PAGE = 100;
const MEMBERSHIPS = "/api/v1/projects/proj-paged/memberships/identities";

const adminPact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/infisical-admin.pact.json", import.meta.url),
			"utf8",
		),
	),
);

const worlds: PactWorld[] = [];

afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

function admin(send: typeof fetch) {
	return createInfisicalAdmin({
		siteUrl: "https://infisical.example.com",
		accessToken: "fixture-instance-admin-token",
		fetch: send,
	});
}

function replayed() {
	const world = pactBackedTransport(adminPact);
	worlds.push(world);
	return { world, admin: admin(world.fetchImpl) };
}

describe("findProjectIdentity", () => {
	it("finds a named identity past the first page of memberships", async () => {
		const { world, admin: replay } = replayed();
		expect(
			await replay.findProjectIdentity({
				projectId: "proj-paged",
				name: "hobo-cd",
			}),
		).toBe(`identity-${PAGE + 5}`);
		expect(world.calls.map((call) => call.path)).toEqual([
			`${MEMBERSHIPS}?limit=${PAGE}&offset=0`,
			`${MEMBERSHIPS}?limit=${PAGE}&offset=${PAGE}`,
		]);
	});

	it("reports no identity only after reading every page", async () => {
		const { world, admin: replay } = replayed();
		expect(
			await replay.findProjectIdentity({
				projectId: "proj-paged",
				name: "hobo-absent",
			}),
		).toBeUndefined();
		expect(world.calls).toHaveLength(2);
	});

	it("reports a membership read the admin pact does not record", async () => {
		const world = pactBackedTransport(adminPact);
		await createInfisicalAdmin({
			siteUrl: "https://infisical.example.com",
			accessToken: "fixture-other-admin-token",
			fetch: world.fetchImpl,
		})
			.findProjectIdentity({ projectId: "proj-paged", name: "hobo-cd" })
			.catch(() => undefined);
		expect(world.fidelityViolations()).toContainEqual(
			expect.objectContaining({
				kind: "header-mismatch",
				method: "GET",
				path: `${MEMBERSHIPS}?limit=${PAGE}&offset=0`,
			}),
		);
	});

	it("refuses to answer when the membership list never ends, which its totalCount excludes", async () => {
		const page = Array.from({ length: PAGE }, (_, index) => ({
			identityId: `identity-${index}`,
			roles: [{ role: "member" }],
			identity: { id: `identity-${index}`, name: `other-${index}` },
		}));
		const send: typeof fetch = async () =>
			Response.json({ identityMemberships: page, totalCount: PAGE });
		const lookup = admin(send).findProjectIdentity({
			projectId: "proj-1",
			name: "hobo-cd",
		});
		await expect(lookup).rejects.toBeInstanceOf(InfisicalError);
		await expect(lookup).rejects.toMatchObject({ code: "invalid-response" });
	});
});

describe("finding what an interrupted setup made", () => {
	it("finds a project by its slug, and says when there is none", async () => {
		const { admin: replay } = replayed();
		expect(await replay.findProject("hobo-ci")).toBe("proj-1");
		expect(await replay.findProject("hobo-absent")).toBeUndefined();
	});

	it("tells the relay's folder from one that is not there", async () => {
		const { admin: replay } = replayed();
		const root = { projectId: "proj-1", environment: "prod" };
		expect(await replay.folderExists({ ...root, name: "hobo-ci-relay" })).toBe(
			true,
		);
		expect(await replay.folderExists({ ...root, name: "absent" })).toBe(false);
	});

	it.each([
		["another slug", { id: "proj-1", slug: "other", type: "secret-manager" }],
		["another product", { id: "proj-1", slug: "hobo-ci", type: "kms" }],
	])("refuses a project with %s", async (_what, body) => {
		await expect(
			admin(async () => Response.json(body)).findProject("hobo-ci"),
		).rejects.toMatchObject({ code: "invalid-response" });
	});

	it("does not read a missing folder list as an empty one", async () => {
		await expect(
			admin(async () => Response.json({})).folderExists({
				projectId: "proj-1",
				environment: "prod",
				name: "hobo-ci-relay",
			}),
		).rejects.toMatchObject({ code: "invalid-response" });
	});
});
