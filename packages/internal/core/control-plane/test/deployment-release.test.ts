import { canonicalManifestHash, parseManifest } from "@hobo/bindles";
import type { PrincipalRef } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	type DeploymentRelease,
	parseDeploymentRelease,
} from "@hobo/policy/deployment-release";
import { expect, it } from "vitest";
import { openCatalogAuthority, openCatalogs } from "../src/catalogs/index.js";
import {
	admitRelease,
	captureReleaseVacancy,
	deploy,
	publishRelease,
	releaseRefusals,
	releaseStatuses,
	stopRelease,
	vacateRelease,
} from "../src/index.js";
import { openOrganizations } from "../src/organizations/index.js";
import { registry } from "./support/memory-gateway.js";
import { memoryStore } from "./support/memory-store.js";

const OPERATOR: PrincipalRef = { kind: "user", id: "user:operator" };
const now = Date.parse("2026-01-10T12:00:00Z");
const proof = "https://example.test/fixture";

function application(annotations: JsonObject, port = "kv") {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { server: { type: "data.v1", port, annotations } },
	});
}
const digest = `sha256:${"a".repeat(64)}`;
const dependency = { image: `registry.test:5000/sample:1.0@${digest}` };
const sample = application({
	dependency,
	release: { application: "sample", modelSignIn: "local" },
});
const bundle = canonicalManifestHash(sample);

function record(change: Partial<DeploymentRelease> = {}) {
	const verified = {
		state: "verified",
		bundle,
		verifiedBy: "fixture reviewer",
		checkedOn: "2026-01-01",
		expiresOn: "2026-01-20",
		proof,
	} as const;
	return parseDeploymentRelease({
		schema: "hobo.deployment-release/v1",
		application: "sample",
		version: 1,
		switch: "on",
		images: ["registry.test:5000/sample", "acme/sample"],
		target: { bundle, provider: "self", modelSignIn: "local" },
		decision: {
			state: "go",
			decidedBy: "fixture owner",
			decidedOn: "2026-01-05",
			retestOn: "2026-01-25",
			measured: ["fixture outcome"],
			knownGaps: [],
			proof,
		},
		legal: {
			state: "approved",
			reviewedBy: "fixture counsel",
			reviewedOn: "2026-01-02",
			proof,
		},
		support: {
			state: "staffed",
			accountable: "fixture lead",
			contact: "fixture channel",
			until: "2026-01-15",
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
		...change,
	});
}

function host() {
	const { store, log } = memoryStore();
	const actorHost = createInMemoryActorHost();
	return {
		store,
		log,
		publish: (change?: Partial<DeploymentRelease>) =>
			publishRelease(store, record(change), OPERATOR),
		stop: () =>
			stopRelease(
				store,
				{
					application: "sample",
					cause: "cross-owner-exposure",
					reportedBy: "fixture operator",
					detail: "fixture incident",
				},
				OPERATOR,
			),
		async up(
			tenant: string,
			bindle = sample,
			nowMs = now,
			deploymentId = `${tenant}-app`,
		) {
			const result = await deploy(
				{ store, actorHost, registry, nowMs: () => nowMs },
				{ deploymentId, bindle },
				{ tenant, actor: { kind: "user", id: `user:${tenant}` } },
			);
			return result.status === "planned"
				? "planned"
				: result.remediations.map(({ code }) => code);
		},
	};
}

it("refuses a declared application on a host without its record, and records nothing", async () => {
	const h = host();
	expect(await h.up("a")).toEqual(["release.record-missing"]);
	expect(h.log).toEqual([]);
});

it("keeps an install in place through a stop and an expiry, and refuses new ones", async () => {
	const h = host();
	await h.publish();
	expect(await h.up("a")).toBe("planned");
	expect(await h.up("b")).toEqual(["release.limit-reached"]);
	await h.stop();
	const later = Date.parse("2026-03-01T00:00:00Z");
	expect(await h.up("a", sample, later)).toBe("planned");
	expect(await h.up("b")).toEqual(["release.stopped", "release.limit-reached"]);
	await expect(h.publish()).rejects.toMatchObject({
		code: "release.version-superseded",
	});
	await h.publish({ version: 2 });
	await vacateRelease(h.store, {
		deploymentId: "a-app",
		tenant: "a",
	});
	expect(await h.up("b")).toBe("planned");
	expect(await h.up("a")).toEqual(["release.limit-reached"]);
});

it("recognises the application by its images when the declaration is removed", async () => {
	const h = host();
	await h.publish();
	expect(await h.up("a", application({ dependency }))).toEqual([
		"release.bundle-mismatch",
		"release.model-sign-in-mismatch",
	]);
	expect(
		await h.up("a", application({ dependency: { image: "other:1.0" } })),
	).toBe("planned");
});

it.each([
	["self", "planned"],
	["other", "rejected"],
] as const)(
	"checks the stored provider on replay when only %s is verified",
	async (provider, status) => {
		const h = host();
		await h.publish();
		expect(await h.up("a")).toBe("planned");
		const deploymentId = "a-app";
		await vacateRelease(h.store, { deploymentId, tenant: "a" });
		await h.publish({
			version: 2,
			target: { bundle, provider, modelSignIn: "local" },
		});
		const deps = {
			store: h.store,
			actorHost: createInMemoryActorHost(),
			nowMs: () => now,
			registry: {
				...registry,
				providers: () => ["other"],
				definitions: () =>
					registry
						.definitions()
						.map((definition) => ({ ...definition, providerId: "other" })),
			},
		};
		const command = { deploymentId, bindle: sample };
		const actor: PrincipalRef = { kind: "user", id: "user:a" };
		const context = { tenant: "a", actor };
		const replay = await deploy(deps, command, context);
		expect(replay.status).toBe(status);
		if (replay.status === "planned") {
			expect(
				replay.plan.resources.map((resource) => resource.provider),
			).toEqual(["self"]);
			return;
		}
		expect(replay.remediations.map(({ code }) => code)).toEqual([
			"release.provider-mismatch",
		]);
		expect(await releaseStatuses(h.store, now)).toMatchObject([
			{ activeInstalls: 0 },
		]);
		await expect(
			deploy(deps, { ...command, config: { region: "eu" } }, context),
		).resolves.toMatchObject({
			status: "planned",
			plan: { resources: [{ provider: "other" }] },
		});
	},
);

it("does not let an unrelated deployment turn into a gated one", async () => {
	const h = host();
	await h.publish({ switch: "off" });
	expect(await h.up("a", application({}))).toBe("planned");
	expect(await h.up("a")).toEqual(["release.switched-off"]);
});

it("admits one of two deployments that race for the last place", async () => {
	const h = host();
	await h.publish();
	const results = await Promise.all([h.up("a"), h.up("b")]);
	expect(results).toContain("planned");
	expect(results).toContainEqual(["release.limit-reached"]);
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ application: "sample", activeInstalls: 1 },
	]);
});

it("refuses a bundle that no provider can serve", async () => {
	const h = host();
	const unplaced = application(
		{ release: { application: "sample", modelSignIn: "local" } },
		"none",
	);
	await h.publish();
	expect(await h.up("b", unplaced)).toEqual([
		"release.bundle-mismatch",
		"release.provider-mismatch",
	]);
	expect(await h.up("a")).toBe("planned");
});

it("keeps an install admitted when an update to it cannot be placed", async () => {
	const h = host();
	await h.publish();
	expect(await h.up("a")).toBe("planned");
	expect(await h.up("a", application({}, "none"))).not.toBe("planned");
	expect(await h.up("b")).toEqual(["release.limit-reached"]);
	await h.stop();
	expect(await h.up("a")).toBe("planned");
});

it("checks an install again when its bundle changes", async () => {
	const h = host();
	await h.publish();
	expect(await h.up("a")).toBe("planned");
	await h.stop();
	const changed = application({
		dependency,
		release: { application: "sample", modelSignIn: "other" },
	});
	expect(await h.up("a", changed)).toEqual([
		"release.stopped",
		"release.bundle-mismatch",
		"release.model-sign-in-mismatch",
	]);
	expect(await h.up("a")).toBe("planned");
});

it.each([
	"acme/sample:1",
	"docker.io/acme/sample",
	"index.docker.io/Acme/sample",
])(
	"recognises %s as the application and refuses its movable tag",
	async (image) => {
		const h = host();
		await h.publish();
		expect(await h.up("a", application({ dependency: { image } }))).toContain(
			"release.image-not-pinned",
		);
	},
);

it("lets an install return to every bundle it was admitted for", async () => {
	const h = host();
	const changed = application(
		{ dependency, release: { application: "sample", modelSignIn: "local" } },
		"http",
	);
	const target = canonicalManifestHash(changed);
	const { evidence } = record();
	const proven = { ...evidence.costs, bundle: target };
	const request = (bindle: typeof sample) => ({
		tenant: "a",
		deploymentId: "a-app",
		history: [],
		serving: true,
		nowMs: now,
		providers: async () => ["self"],
		bindle,
	});
	const refused = async (bindle: typeof sample) =>
		(await releaseRefusals(h.store, request(bindle))).map(({ code }) => code);
	await h.publish();
	await admitRelease(h.store, request(sample));
	await h.publish({
		version: 2,
		target: { bundle: target, provider: "self", modelSignIn: "local" },
		evidence: {
			firstUse: proven,
			offline: proven,
			costs: proven,
			backup: proven,
			recovery: proven,
			cleanup: proven,
		},
	});
	const update = await admitRelease(h.store, request(changed));
	expect(update.refusals).toEqual([]);
	await h.stop();
	expect(await refused(changed)).toEqual([]);
	await update.withdraw();
	expect(await refused(sample)).toEqual([]);
	expect(await refused(application({ dependency }, "queue"))).toContain(
		"stopped",
	);
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ activeInstalls: 1 },
	]);
});

it.each(["during teardown", "on append conflict"])(
	"retains a same-key admission replaced %s",
	async (when) => {
		const h = host();
		await h.publish();
		const request = {
			tenant: "a",
			deploymentId: "a-app",
			history: [],
			serving: false,
			nowMs: now,
			providers: async () => ["self"],
			bindle: sample,
		};
		await admitRelease(h.store, request);
		let replaced = false;
		const replace = async () => {
			replaced = true;
			expect((await admitRelease(h.store, request)).refusals).toEqual([]);
		};
		const vacate = await captureReleaseVacancy(
			{
				read: h.store.read,
				async append(stream, events, options) {
					if (!replaced) await replace();
					return h.store.append(stream, events, options);
				},
			},
			request,
		);
		if (when === "during teardown") await replace();
		await vacate();
		expect(replaced).toBe(true);
		expect(await h.up("b")).toEqual(["release.limit-reached"]);
	},
);

it("rechecks a waiting promotion when another release fact wins the append", async () => {
	const h = host();
	await h.publish();
	expect(await h.up("a")).toBe("planned");
	const vacate = await captureReleaseVacancy(h.store, {
		tenant: "a",
		deploymentId: "a-app",
	});
	let waiting = false;
	await vacate(async () => {
		if (waiting) return false;
		await h.publish({ version: 2 });
		waiting = true;
		return true;
	});
	expect(await h.up("b")).toEqual(["release.limit-reached"]);
});

it("frees the place of a first install that is held, retried and refused", async () => {
	const h = host();
	await h.publish();
	const request = {
		tenant: "a",
		deploymentId: "a-app",
		history: [],
		serving: false,
		nowMs: now,
		providers: async () => ["self"],
		bindle: sample,
	};
	await admitRelease(h.store, request);
	const retried = await admitRelease(h.store, request);
	await retried.withdraw();
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ activeInstalls: 0 },
	]);
});

it("frees the place a running deployment took when its switch to the application is refused", async () => {
	const h = host();
	await h.publish();
	const request = {
		tenant: "a",
		deploymentId: "a-app",
		history: [],
		serving: true,
		nowMs: now,
		providers: async () => ["self"],
		bindle: sample,
	};
	const switched = await admitRelease(h.store, request);
	expect(await h.up("b")).toEqual(["release.limit-reached"]);
	await switched.withdraw();
	expect(await h.up("b")).toBe("planned");
});

it("does not count an admission whose deployment ID another tenant holds", async () => {
	const h = host();
	await h.publish({
		stage: { name: "internal", accountable: "fixture lead", maxInstalls: 1 },
	});
	expect(await h.up("b", application({}), now, "shared")).toBe("planned");
	expect(await h.up("a", sample, now, "shared").catch(() => "denied")).toBe(
		"denied",
	);
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ activeInstalls: 0 },
	]);
	expect(await h.up("c")).toBe("planned");
});

it("gives the place back when the tenant's quota refuses, and names no tenant user", async () => {
	const h = host();
	await h.publish();
	const quota = {
		claim: async () => {
			throw Object.assign(new Error("fixture"), { code: "limit-reached" });
		},
		release: async () => ({ kind: "released" as const }),
	};
	await expect(
		deploy(
			{
				store: h.store,
				actorHost: createInMemoryActorHost(),
				registry,
				nowMs: () => now,
				tenantQuota: quota,
			},
			{ deploymentId: "a-app", bindle: sample },
			{ tenant: "a", actor: { kind: "user", id: "user:a" } },
		),
	).rejects.toMatchObject({ code: "gateway.quota-denied" });
	expect(await h.up("b")).toBe("planned");
	expect(
		JSON.stringify(h.log.filter(({ type }) => type.startsWith("release."))),
	).not.toContain("user:a");
});

async function catalogReplacement() {
	const h = host();
	await h.publish();
	const { store } = h;
	const member = { tenant: "a", principal: "idp.example/ada" };
	const { id } = await openOrganizations({
		store,
		member,
		newId: () => "acme",
		mayAssignProject: async () => true,
	}).create("Acme");
	const shared = {
		...registry,
		providers: () => ["self", "other"],
		definitions: () =>
			["self", "other"].flatMap((providerId, index) =>
				registry.definitions().map((definition) => ({
					...definition,
					id: `${providerId}:kv`,
					providerId,
					priority: 2 - index,
				})),
			),
	};
	const deps = {
		store,
		actorHost: createInMemoryActorHost(),
		nowMs: () => now,
		registry: shared,
		catalogs: openCatalogAuthority({ store }),
	};
	const context = {
		tenant: member.tenant,
		actor: { kind: "user", id: member.principal } as const,
	};
	const command = { deploymentId: "a-app", bindle: sample };
	const up = () => deploy(deps, command, context);
	const first = await up();
	expect(first).toMatchObject({
		status: "planned",
		plan: { resources: [{ provider: "self" }] },
	});
	await openCatalogs({ store, member, registry: shared }).decideShared(
		id,
		"self",
		"blocked",
		"Contract ended",
	);
	return { ...h, first, up, context, command };
}

it("checks the catalog replacement against the release before changing the plan", async () => {
	const h = await catalogReplacement();
	const before = h.log.length;
	await expect(h.up()).resolves.toMatchObject({
		status: "rejected",
		remediations: [{ code: "release.provider-mismatch" }],
	});
	expect(h.log).toHaveLength(before);
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ activeInstalls: 1 },
	]);
	await h.publish({
		version: 2,
		target: { bundle, provider: "other", modelSignIn: "local" },
	});
	await expect(h.up()).resolves.toMatchObject({
		status: "planned",
		plan: { resources: [{ provider: "other" }] },
	});
});

it("does not take an install for a withdrawn budgeted replay", async () => {
	const h = await catalogReplacement();
	const { deploymentId } = h.command;
	await h.store.append(
		h.first.streamId,
		[{ type: "hosting.BudgetReserved", data: { deploymentId } }],
		{ expectedSeq: h.first.seq, ...h.context },
	);
	await vacateRelease(h.store, { deploymentId, tenant: h.context.tenant });
	const before = h.log.length;
	await expect(h.up()).resolves.toMatchObject({
		status: "rejected",
		remediations: [{ code: "catalog.entry-not-allowed" }],
	});
	expect(h.log).toHaveLength(before);
	expect(await releaseStatuses(h.store, now)).toMatchObject([
		{ activeInstalls: 0 },
	]);
});

it("gives the organization's reason and keeps the release place free when its catalog blocks the provider", async () => {
	const h = host();
	await h.publish();
	const { store } = h;
	const principal = "idp.example/ada";
	const member = { tenant: "acme", principal };
	let issued = 0;
	const organizations = openOrganizations({
		store,
		member,
		newId: () => `id-${++issued}`,
		mayAssignProject: async () => true,
	});
	const { id } = await organizations.create("Acme");
	const { workspaces } = await organizations.createWorkspace(id, "Main");
	await organizations.assignProject(id, workspaces[0]?.id ?? "", "shop");
	await openCatalogs({ store, member, registry }).decideShared(
		id,
		"self",
		"blocked",
		"No contract",
	);
	const refused = await deploy(
		{
			store,
			actorHost: createInMemoryActorHost(),
			registry,
			catalogs: openCatalogAuthority({ store }),
			nowMs: () => now,
		},
		{ deploymentId: "shop", bindle: sample },
		{ tenant: "acme", actor: { kind: "user", id: principal } },
	);
	expect(refused).toMatchObject({
		status: "rejected",
		remediations: [
			{
				code: "catalog.entry-not-allowed",
				remediation: expect.stringContaining("No contract"),
			},
			{},
		],
	});
	expect(await h.up("globex")).toBe("planned");
});
