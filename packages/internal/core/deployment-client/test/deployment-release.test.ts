import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalManifestHash, parseManifest } from "@hobo/bindles";
import { PromotionState } from "@hobo/cd-core";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentQuotaAuthority,
	type PlannerRegistry,
	parseRecoveryEvidence,
	publishRelease,
	releaseStatuses,
	stopRelease,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { parseDeploymentRelease } from "@hobo/policy/deployment-release";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import { createYardClient, type YardSession } from "../src/index.js";
import {
	createFakeDelivery,
	fakeBuildManifestCodec,
} from "../src/testing/cd-delivery-fakes.js";

const OPERATOR: PrincipalRef = { kind: "user", id: "user:operator" };
const TENANT = "acme";
const proof = "https://example.test/fixture";
const dayMs = 86_400_000;
const day = (offset: number) =>
	new Date(Date.now() + offset * dayMs).toISOString().slice(0, 10);

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		},
	],
};

const manifest = (annotations: Record<string, Record<string, string>>) =>
	parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { server: { type: "data.v1", port: "kv", annotations } },
	});
const sample = manifest({
	release: { application: "sample", modelSignIn: "local" },
});
const bundle = canonicalManifestHash(sample);

const release = (version: number) => {
	const verified = {
		state: "verified",
		bundle,
		verifiedBy: "fixture reviewer",
		checkedOn: day(-1),
		expiresOn: day(5),
		proof,
	};
	return parseDeploymentRelease({
		schema: "hobo.deployment-release/v1",
		application: "sample",
		version,
		switch: "on",
		images: ["registry.test/sample"],
		target: { bundle, provider: "self", modelSignIn: "local" },
		decision: {
			state: "go",
			decidedBy: "fixture owner",
			decidedOn: day(-1),
			retestOn: day(5),
			measured: ["fixture outcome"],
			knownGaps: [],
			proof,
		},
		legal: {
			state: "approved",
			reviewedBy: "fixture counsel",
			reviewedOn: day(-1),
			proof,
		},
		support: {
			state: "staffed",
			accountable: "fixture lead",
			contact: "fixture channel",
			until: day(5),
		},
		stage: { name: "internal", accountable: "fixture lead", maxInstalls: 1 },
		evidence: {
			firstUse: verified,
			offline: verified,
			costs: verified,
			backup: verified,
			recovery: verified,
			cleanup: verified,
		},
	});
};

function yard(
	lane: "cloud" | "cd",
	region?: string,
	tenantQuota?: DeploymentQuotaAuthority,
) {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-yard-release-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	onTestFinished(() => {
		store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const base = {
		store,
		actorHost: createInMemoryActorHost(),
		registry,
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async () => ({}),
				destroy: async () => {},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const { cd: delivery, knobs } = createFakeDelivery({
		store,
		registry,
		orchestrator: base,
		tenant: TENANT,
	});
	const artifacts = { ...delivery.artifacts };
	const promotions = { ...delivery.promotions };
	let onVacate: (() => Promise<void>) | undefined;
	const client = createYardClient({
		...base,
		...(tenantQuota && { tenantQuota }),
		store: {
			...store,
			async append(stream, events, options) {
				if (
					onVacate &&
					events.some(({ type }) => type === "release.DeploymentVacated")
				) {
					const run = onVacate;
					onVacate = undefined;
					await run();
				}
				return store.append(stream, events, options);
			},
		},
		deployment:
			lane === "cloud"
				? { kind: "cloud" }
				: {
						kind: "cd",
						cd: { ...delivery, artifacts, promotions },
						buildManifest: fakeBuildManifestCodec,
						campConfig: async () => (region ? { region } : undefined),
					},
	});
	const session = (owner: string): YardSession => ({
		tenant: TENANT,
		principal: { kind: "user", id: `user:${owner}` },
		token: "fixture",
		issuedAt: new Date().toISOString(),
	});
	return {
		store,
		client,
		session,
		onVacate(action: () => Promise<void>) {
			onVacate = action;
		},
		holdPromotions: () => {
			knobs.gate = "require-approval";
		},
		setPromotionState: (state: PromotionState) => {
			knobs.gate = "require-approval";
			promotions.get = async (id) => {
				const promotion = await delivery.promotions.get(id);
				return promotion && { ...promotion, state };
			};
			promotions.list = async (query) =>
				(await delivery.promotions.list(query)).map((promotion) => ({
					...promotion,
					state,
				}));
		},
		loseArtifacts: () => {
			artifacts.get = async () => undefined;
		},
		async up(owner: string, bindle = sample, to?: string) {
			const { result, receipt } = await client.deliver(bindle, {
				deploymentId: `${owner}-app`,
				session: session(owner),
				to,
			});
			return {
				receipt,
				outcome:
					result.status === "rejected"
						? result.remediations.map(({ code }) => code)
						: result.status,
			};
		},
		async down(owner: string, source: "bindle" | "record" = "bindle") {
			const options = {
				deploymentId: `${owner}-app`,
				session: session(owner),
				recoveryEvidence: [
					parseRecoveryEvidence({
						resourceId: "server",
						statement: "waiver:test data",
					}),
				],
			};
			const { result } =
				source === "record"
					? await client.teardownRecorded(options)
					: await client.teardown(sample, options);
			return result.status;
		},
	};
}

it.each(["cloud", "cd"] as const)(
	"holds new installs to the release and leaves existing owners alone on the %s lane",
	async (lane) => {
		const { store, up, down } = yard(lane);
		expect((await up("a")).outcome).toEqual(["release.record-missing"]);
		await publishRelease(store, release(1), OPERATOR);
		expect((await up("a")).outcome).toBe("deployed");
		expect((await up("b")).outcome).toEqual(["release.limit-reached"]);
		await stopRelease(
			store,
			{
				application: "sample",
				cause: "unexpected-charge",
				reportedBy: "fixture operator",
				detail: "fixture incident",
			},
			OPERATOR,
		);
		expect((await up("a")).outcome).toBe("deployed");
		expect(await down("b")).toBe("destroyed");
		expect(await down("a")).toBe("destroyed");
		expect((await up("a")).outcome).toEqual(["release.stopped"]);
		await publishRelease(store, release(2), OPERATOR);
		expect((await up("b")).outcome).toBe("deployed");
		expect(await releaseStatuses(store, Date.now())).toMatchObject([
			{ activeInstalls: 1 },
		]);
	},
);

it.each([
	["cloud", "bindle"],
	["cloud", "record"],
	["cd", "bindle"],
	["cd", "record"],
] as const)(
	"keeps a replacement install when the old %s teardown from the %s retries the vacancy",
	async (lane, source) => {
		const { store, up, down, onVacate } = yard(lane);
		await publishRelease(store, release(1), OPERATOR);
		expect((await up("a")).outcome).toBe("deployed");
		let replaced = false;
		onVacate(async () => {
			expect((await up("a")).outcome).toBe("deployed");
			replaced = true;
		});
		expect(await down("a", source)).toBe("destroyed");
		expect(replaced).toBe(true);
		expect((await up("b")).outcome).toEqual(["release.limit-reached"]);
	},
);

it.each(["bindle", "record"] as const)(
	"keeps the place if a promotion starts while CD teardown from the %s retries",
	async (source) => {
		const { store, up, down, setPromotionState, onVacate } = yard("cd");
		await publishRelease(store, release(1), OPERATOR);
		expect((await up("a")).outcome).toBe("deployed");
		let retried = false;
		onVacate(async () => {
			retried = true;
			setPromotionState(PromotionState.APPLYING);
			await publishRelease(store, release(2), OPERATOR);
		});
		expect(await down("a", source)).toBe("destroyed");
		expect(retried).toBe(true);
		expect((await up("b")).outcome).toEqual(["release.limit-reached"]);
		setPromotionState(PromotionState.REJECTED);
		expect(await down("a", source)).toBe("destroyed");
		expect(await releaseStatuses(store, Date.now())).toMatchObject([
			{ activeInstalls: 0 },
		]);
	},
);

it("withdraws only the rejected reopening when a second host installs under the same key", async () => {
	let onClaim: (() => Promise<void>) | undefined;
	const { store, up, down } = yard("cloud", undefined, {
		async claim() {
			if (!onClaim) return {};
			const run = onClaim;
			onClaim = undefined;
			await run();
			throw Object.assign(new Error("quota refused"), {
				code: "limit-reached",
			});
		},
		release: async () => ({ kind: "existing" }),
	});
	await publishRelease(store, release(1), OPERATOR);
	expect((await up("a")).outcome).toBe("deployed");
	expect(await down("a")).toBe("destroyed");
	onClaim = async () => {
		expect((await up("a")).outcome).toBe("deployed");
	};
	expect((await up("a")).outcome).toEqual(["quota.limit-reached"]);
	expect((await up("b")).outcome).toEqual(["release.limit-reached"]);
});

it("gives the place back when the promotion of a first install is rejected", async () => {
	const { store, up, setPromotionState } = yard("cd");
	await publishRelease(store, release(1), OPERATOR);
	setPromotionState(PromotionState.REJECTED);
	expect((await up("a")).outcome).toEqual(["HOBO_PROMOTION_REFUSED"]);
	expect(await releaseStatuses(store, Date.now())).toMatchObject([
		{ activeInstalls: 0 },
	]);
});

it("returns the first place refused on a deployment already serving an unrelated build", async () => {
	const { store, up, setPromotionState } = yard("cd");
	await publishRelease(store, release(1), OPERATOR);
	expect((await up("a", manifest({}))).outcome).toBe("deployed");
	setPromotionState(PromotionState.REJECTED);
	expect((await up("a")).outcome).toEqual(["HOBO_PROMOTION_REFUSED"]);
	expect(await releaseStatuses(store, Date.now())).toMatchObject([
		{ activeInstalls: 0 },
	]);
});

it.each(["bindle", "record"] as const)(
	"keeps the place after CD teardown from the %s while a promotion can still apply",
	async (source) => {
		const { store, up, down, holdPromotions, setPromotionState } = yard("cd");
		const active = async () =>
			(await releaseStatuses(store, Date.now()))[0]?.activeInstalls;
		await publishRelease(store, release(1), OPERATOR);
		holdPromotions();
		expect((await up("a")).outcome).toEqual(["HOBO_PROMOTION_HELD"]);
		await down("a", source);
		expect(await active()).toBe(1);
		setPromotionState(PromotionState.APPLYING);
		expect(await down("a", source)).toBe("destroyed");
		expect((await up("b")).outcome).toEqual(["release.limit-reached"]);
		setPromotionState(PromotionState.REJECTED);
		await down("a", source);
		expect(await active()).toBe(0);
	},
);

it("lets an owner redeploy the bundle they rolled back to during a stop", async () => {
	const { store, client, session, up } = yard("cd");
	const plain = manifest({});
	await publishRelease(store, release(1), OPERATOR);
	const first = await up("a");
	expect(first.outcome).toBe("deployed");
	expect((await up("a", plain)).outcome).toBe("deployed");
	await stopRelease(
		store,
		{
			application: "sample",
			cause: "operator",
			reportedBy: "fixture operator",
			detail: "fixture incident",
		},
		OPERATOR,
	);
	const { result } = await client.deliver(sample, {
		deploymentId: "a-app",
		session: session("a"),
		rollback: true,
	});
	expect(result.status).toBe("deployed");
	expect((await up("a")).outcome).toBe("deployed");
});

it("checks the build that --to selects, not the project's current Bindle", async () => {
	const { up, down } = yard("cd");
	const plain = manifest({});
	expect((await up("a", plain)).outcome).toBe("deployed");
	const refused = await up("a");
	expect(refused.outcome).toEqual(["release.record-missing"]);
	expect(await down("a")).toBe("destroyed");
	expect((await up("a", plain, refused.receipt?.buildId)).outcome).toEqual([
		"release.record-missing",
	]);
});

it("checks the providers of the Camp's own plan, not of the caller's flags", async () => {
	const { store, up } = yard("cd", "nowhere");
	await publishRelease(store, release(1), OPERATOR);
	expect((await up("a")).outcome).toEqual(["release.provider-mismatch"]);
});

it("gives the release reasons before asking for a hosting budget", async () => {
	const { store, client, session } = yard("cloud");
	const budgeted = () =>
		client
			.deliver(sample, {
				deploymentId: "a-app",
				session: session("a"),
				config: { budgetId: "fixture" },
			})
			.then(({ result }) =>
				result.status === "rejected"
					? result.remediations.map(({ code }) => code)
					: result.status,
			);
	expect(await budgeted()).toEqual(["release.record-missing"]);
	await publishRelease(store, release(1), OPERATOR);
	expect(await budgeted()).toEqual(["budget.authority-required"]);
	expect(await releaseStatuses(store, Date.now())).toMatchObject([
		{ activeInstalls: 0 },
	]);
});

it("refuses a selected build whose declaration cannot be read", async () => {
	const { store, up, down, loseArtifacts } = yard("cd");
	await publishRelease(store, release(1), OPERATOR);
	const { receipt } = await up("a");
	expect(await down("a")).toBe("destroyed");
	loseArtifacts();
	expect(await up("a", manifest({}), receipt?.buildId)).toMatchObject({
		outcome: ["HOBO_BUILD_DECLARATION_MISMATCH"],
	});
});
