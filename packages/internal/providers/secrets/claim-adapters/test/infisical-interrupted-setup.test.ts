import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	provisionSelfHostedInfisical,
	relayStoreLayout,
	verifySelfHostedInfisicalClaim,
} from "../src/index.js";
import {
	type StubInfisical,
	startStubInfisical,
} from "../src/testing/stub-infisical.js";
import { RELAY_GITHUB_SUBJECT } from "./support/github-subject.js";
import { ownedCustody } from "./support/owned-custody.js";

const NOW = Date.parse("2026-11-12T10:00:00.000Z");
const layout = relayStoreLayout({
	vercelTeamSlug: "hobo-team",
	vercelTeamId: "team_fixture",
	vercelProjectId: "prj_fixture",
	github: RELAY_GITHUB_SUBJECT,
});

type Interruption = Readonly<{ at: number; when: "before" | "after" }>;

let stub: StubInfisical;
let custody: ReturnType<typeof ownedCustody>;
let passwords: number;
beforeEach(async () => {
	stub = await startStubInfisical();
	custody = ownedCustody({
		seal: (value) => Buffer.from(value).toString("base64"),
		open: (sealed) => Buffer.from(sealed, "base64").toString(),
	});
	passwords = 0;
});
afterEach(() => stub.close());

function provision(attempt: number, interruption?: Interruption) {
	const writes: string[] = [];
	const send: typeof fetch = async (target, init) => {
		const write = init?.method === "POST";
		const interrupted = write && writes.length === interruption?.at;
		if (write) writes.push(String(target).slice(stub.url.length));
		if (interrupted && interruption.when === "before") throw new Error("down");
		const answer = await fetch(target, init);
		if (interrupted) {
			await answer.body?.cancel();
			throw new Error("lost");
		}
		return answer;
	};
	return {
		writes,
		result: provisionSelfHostedInfisical({
			siteUrl: stub.url,
			ownerEmail: "owner@hobo.invalid",
			organization: "hobo",
			layout,
			deploymentRef: "ci-vercel",
			...custody,
			now: new Date(NOW + attempt * 60_000),
			generatePassword: () =>
				`stub-generated-password-0123456789-${++passwords}`,
			fetch: send,
			allowLoopback: true,
		}),
	};
}

function inventory() {
	return {
		projects: stub.projects.map(({ slug }) => slug),
		folders: stub.folders.map(({ name }) => name),
		identities: stub.identities.map(({ name, oidc }) => [
			name,
			oidc?.boundSubject,
		]),
	};
}

const WHOLE = {
	projects: ["hobo-ci", "hobo-ci-deploy"],
	folders: ["hobo-ci-relay"],
	identities: [
		["Instance Admin Identity", undefined],
		["hobo-ci-relay", layout.relayTrust.subject],
		["hobo-ci-deploy", layout.deployTrust.subject],
		["hobo-ci-deploy-reader", layout.deployReaderTrust.subject],
	],
};
const WRITES = 10;
const interruptions = Array.from({ length: WRITES }, (_, at) => [
	{ at, when: "before" } as const,
	{ at, when: "after" } as const,
]).flat();

describe("a self-hosted setup that stopped halfway", () => {
	it("makes every resource with the writes the cases below interrupt", async () => {
		const run = provision(0);
		await run.result;
		expect(run.writes).toHaveLength(WRITES);
		expect(run.writes[0]).toBe("/api/v1/admin/bootstrap");
		expect(inventory()).toEqual(WHOLE);
	});

	it.each(
		interruptions.filter(({ at, when }) => at !== 0 || when === "before"),
	)(
		"continues after write $at failed $when it took effect",
		async (interruption) => {
			await expect(provision(0, interruption).result).rejects.toMatchObject({
				code: "SECRET_STORE_PROVIDER_FAILED",
			});

			const { binding, bundle } = await provision(1).result;

			expect(inventory()).toEqual(WHOLE);
			expect(binding.projectId).toBe(stub.projects[0]?.id);
			expect(binding.deployProjectId).toBe(stub.projects[1]?.id);
			const [item] = bundle.items;
			const { value } = await custody.store.redeem({
				id: item?.oneTimeActionRef ?? "",
				principal: custody.owner,
				audience: item?.providerId ?? "",
				now: NOW + 120_000,
			});
			expect(value).toContain("password=stub-generated-password-0123456789-1");
		},
	);

	it.each([
		[
			"a project",
			() => stub.projects.push({ id: "owner-project", slug: "hobo-ci" }),
		],
		[
			"an identity",
			() => {
				stub.projects.push({
					id: "marked-project",
					slug: "hobo-ci",
					description: "managed-by=hobo",
				});
				stub.identities.push({
					id: "owner-identity",
					name: "hobo-ci-relay",
					projectId: "marked-project",
					oidc: { boundSubject: "owner-subject" },
				});
			},
		],
	])(
		"leaves %s with HoBo's name alone when HoBo did not make it",
		async (_what, ownerMakes) => {
			await expect(
				provision(0, { at: 1, when: "before" }).result,
			).rejects.toThrow();
			ownerMakes();
			const before = structuredClone([stub.projects, stub.identities]);
			await expect(provision(1).result).rejects.toThrow(
				/ownership-unproven.*managed-by=hobo/u,
			);
			expect([stub.projects, stub.identities]).toEqual(before);
		},
	);

	it("says so when the bootstrap answer, and with it the only token, was lost", async () => {
		const lost = { at: 0, when: "after" } as const;
		await expect(provision(0, lost).result).rejects.toThrow();
		await expect(provision(1).result).rejects.toThrow(
			/already set up.*reset the empty instance/iu,
		);
		expect(stub.projects).toEqual([]);

		const reset = await startStubInfisical();
		await stub.close();
		stub = reset;
		await provision(2).result;
		expect(inventory()).toEqual(WHOLE);
	});

	it("never calls an instance empty when it only refuses the saved token", async () => {
		await provision(0).result;
		stub.identities.splice(0, 1);
		for (const attempt of [1, 2])
			await expect(provision(attempt).result).rejects.toThrow(
				/^(?!.*empty).*bootstrap/u,
			);
		expect(stub.projects).toHaveLength(2);
	});

	it("forgets the setup once the claim is finalized", async () => {
		const { bundle } = await provision(0).result;
		const [item] = bundle.items;
		if (item === undefined) throw new Error("the bundle has no item");
		await verifySelfHostedInfisicalClaim({
			item,
			nowMs: NOW + 1000,
			...custody,
		});
		const setup = custody.store
			.audit()
			.filter(({ id }) => id.startsWith("secret-store.setup."));
		expect(setup.at(-1)?.outcome).toBe("revoked");
	});
});
