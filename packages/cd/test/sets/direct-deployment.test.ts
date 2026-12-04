import {
	CLOUD_EVENTS,
	deploymentDeployed,
	deploymentPlanned,
	deploymentRequested,
	deploymentRolledBack,
} from "@hobo/cloud";
import type { JsonObject } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { SetOrigin } from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import {
	createDesiredState,
	foldDirectDeployment,
} from "../../src/sets/index.js";
import {
	camp,
	createFakeArtifactStore,
	createFakeEventStore,
	createRecordingTelemetry,
	ctxAt,
	OPERATOR,
	planOf,
	SHOP_V1,
	T0,
} from "./fakes.js";

const plan = planOf(SHOP_V1);

async function recordDeployment(
	store: ReturnType<typeof createFakeEventStore>,
	deploymentId: string,
	outcome: "deployed" | "rolled-back" | "planned",
	config: JsonObject = {},
) {
	const events = [
		deploymentRequested({
			deploymentId,
			bindleHash: "sha256:bindle",
			tenant: "acme",
			config,
		}),
		...SHOP_V1.map((resource) => ({
			type: CLOUD_EVENTS.MatchDecided,
			data: {
				deploymentId,
				resource: resource.name,
				winner: `${resource.name}-def`,
				providerId: "aws",
				port: "hobo:runtime/workflow",
				rationale: "cheapest",
			},
		})),
		deploymentPlanned({ deploymentId, planHash: "sha256:direct-plan", plan }),
	];
	if (outcome === "deployed") {
		events.push(
			deploymentDeployed({
				deploymentId,
				setId: `${deploymentId}-set`,
				resourceIds: SHOP_V1.map((r) => r.name),
			}),
		);
	} else if (outcome === "rolled-back") {
		events.push(
			deploymentRolledBack({
				deploymentId,
				targetSetId: `${deploymentId}-previous-set`,
				reason: "no-go",
			}),
		);
	}
	await store.append(`deployment:${deploymentId}`, events, {
		expectedSeq: 0,
		actor: OPERATOR,
		tenant: "acme",
	});
}

describe("direct deployment projection", () => {
	it("adopts a direct deployment with its recorded Set origin and a verifiable blob", async () => {
		const store = createFakeEventStore();
		const telemetry = createRecordingTelemetry();
		await recordDeployment(store, "shop", "deployed");
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "acme",
			now: () => T0,
			telemetry,
		});
		expect(await desired.current(camp("shop"))).toBeUndefined();
		const { adopted, skipped } = await desired.adoptDirectDeployments(
			ctxAt(T0),
		);
		expect(adopted).toHaveLength(1);
		expect(skipped).toEqual([]);
		const current = await desired.current(camp("shop"));
		expect(current?.origin).toBe(SetOrigin.DIRECT_DEPLOYMENT);
		expect(current?.gateDecisionId).toBe("direct-deployment:deployment:shop@5");
		expect(current?.predecessorSetId).toBe("");
		if (!current) throw new Error("no current Set");
		expect(adopted[0]?.setId).toBe(current.setId);
		const resolved = await desired.resolved(current);
		expect(resolved.plan.resources.map((r) => r.name)).toEqual([
			"shop.api",
			"shop.cache",
			"shop.db",
		]);
		expect(resolved.matches.map((m) => m.providerId)).toEqual([
			"aws",
			"aws",
			"aws",
		]);
		expect(
			store.log
				.filter((e) => e.event.streamId === CD_STREAMS.campSpec("shop"))
				.map((e) => e.event.type),
		).toEqual([CD_EVENTS.SetCreated]);
		expect(
			telemetry.points.some(
				(p) => p.name === "hobo.cd.sets.direct_deployments_adopted",
			),
		).toBe(true);
	});

	it("is idempotent and never overwrites a Camp that already has desired state", async () => {
		const store = createFakeEventStore();
		await recordDeployment(store, "shop", "deployed");
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "acme",
			now: () => T0,
		});
		await desired.adoptDirectDeployments(ctxAt(T0));
		expect(
			(await desired.adoptDirectDeployments(ctxAt(T0 + 1))).adopted,
		).toEqual([]);
		expect(
			store.log.filter((e) => e.event.type === CD_EVENTS.SetCreated),
		).toHaveLength(1);
	});

	it("a rolled-back or merely planned deployment yields no current Set", async () => {
		const store = createFakeEventStore();
		await recordDeployment(store, "rolled", "rolled-back");
		await recordDeployment(store, "planned", "planned");
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "acme",
			now: () => T0,
		});
		expect((await desired.adoptDirectDeployments(ctxAt(T0))).adopted).toEqual(
			[],
		);
		expect(await desired.current(camp("rolled"))).toBeUndefined();
	});

	it("maps a direct deployment to config.campId when one was recorded", async () => {
		const store = createFakeEventStore();
		await recordDeployment(store, "shop", "deployed", {
			campId: "prod-aws",
			environment: "production",
		});
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "acme",
			now: () => T0,
		});
		await desired.adoptDirectDeployments(ctxAt(T0));
		const set = await desired.current(camp("prod-aws"));
		expect(set?.environment).toBe("production");
		expect(await desired.current(camp("shop"))).toBeUndefined();
	});

	it("two deployments sharing a Camp: the most recently Deployed one becomes the current Set", async () => {
		const store = createFakeEventStore();
		const config = { campId: "prod-aws", environment: "production" };
		// Older deployment: three matches, so its Deployed event has the
		// higher per-stream seq (6) than the newer one's (5).
		await recordDeployment(store, "older", "deployed", config);
		await store.append(
			"deployment:newer",
			[
				{
					type: CLOUD_EVENTS.DeploymentRequested,
					data: { deploymentId: "newer", tenant: "acme", config },
				},
				...SHOP_V1.slice(0, 2).map((resource) => ({
					type: CLOUD_EVENTS.MatchDecided,
					data: {
						deploymentId: "newer",
						resource: resource.name,
						providerId: "gcp",
						port: "hobo:runtime/workflow",
						rationale: "newer",
					},
				})),
				{
					type: CLOUD_EVENTS.DeploymentPlanned,
					data: { deploymentId: "newer", planHash: "sha256:n", plan },
				},
				{
					type: CLOUD_EVENTS.DeploymentDeployed,
					data: { deploymentId: "newer", setId: "newer-set", resourceIds: [] },
				},
			],
			{ expectedSeq: 0, actor: OPERATOR, tenant: "acme" },
		);
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "acme",
			now: () => T0,
		});
		const { adopted } = await desired.adoptDirectDeployments(ctxAt(T0));
		expect(adopted).toHaveLength(1);
		const current = await desired.current(camp("prod-aws"));
		expect(current?.gateDecisionId).toBe(
			"direct-deployment:deployment:newer@4",
		);
	});

	it("tracks the exact plan and provider matches that reached deployment", () => {
		const envelope = <T>(type: string, data: T, seq: number) => ({
			id: `e${seq}`,
			type,
			v: 1,
			streamId: "deployment:x",
			seq,
			ts: `2026-11-12T00:00:0${seq}.000Z`,
			actor: OPERATOR,
			tenant: "acme",
			data,
		});
		const draft = planOf(SHOP_V1.slice(0, 1));
		const match = (providerId: string, seq: number) =>
			envelope(
				CLOUD_EVENTS.MatchDecided,
				{
					deploymentId: "x",
					resource: "shop.api",
					providerId,
					port: "compute",
					rationale: providerId,
				},
				seq,
			);
		const events = [
			match("aws", 1),
			envelope(CLOUD_EVENTS.DeploymentPlanned, { deploymentId: "x", plan }, 2),
			match("gcp", 3),
			envelope(
				CLOUD_EVENTS.DeploymentDeployed,
				{ deploymentId: "x", setId: "s", resourceIds: ["shop.api"] },
				4,
			),
			envelope(
				CLOUD_EVENTS.DeploymentPlanned,
				{ deploymentId: "x", plan: draft },
				5,
			),
		];
		const folded = foldDirectDeployment(events);
		expect(folded?.state).toBe("deployed");
		expect(folded?.planSeq).toBe(2);
		expect(folded?.plan.resources).toHaveLength(plan.resources.length);
		expect(folded?.plannedAt).toBe("2026-11-12T00:00:02.000Z");
		expect(folded?.matches.map((match) => match.providerId)).toEqual(["aws"]);
		const next = foldDirectDeployment([
			...events,
			envelope(
				CLOUD_EVENTS.DeploymentDeployed,
				{ deploymentId: "x", setId: "new", resourceIds: ["shop.api"] },
				6,
			),
		]);
		expect(next?.planSeq).toBe(5);
		expect(next?.matches.map((match) => match.providerId)).toEqual(["gcp"]);
	});

	it("skips a direct deployment whose stored blob size disagrees (B4)", async () => {
		const store = createFakeEventStore();
		await recordDeployment(store, "shop", "deployed");
		const artifacts = createFakeArtifactStore();
		artifacts.lieAboutSize = 1n;
		const desired = createDesiredState({
			store,
			artifacts,
			tenant: "acme",
			now: () => T0,
		});
		const { adopted, skipped } = await desired.adoptDirectDeployments(
			ctxAt(T0),
		);
		expect(adopted).toEqual([]);
		expect(skipped.map((r) => r.code)).toEqual(["blob-digest-mismatch"]);
		expect(await desired.current(camp("shop"))).toBeUndefined();
	});

	it("only adopts the caller's tenant", async () => {
		const store = createFakeEventStore();
		await recordDeployment(store, "shop", "deployed");
		const desired = createDesiredState({
			store,
			artifacts: createFakeArtifactStore(),
			tenant: "other",
			now: () => T0,
		});
		expect(
			(await desired.adoptDirectDeployments({ ...ctxAt(T0), tenant: "other" }))
				.adopted,
		).toEqual([]);
	});

	it("foldDirectDeployment is a pure fold over one deployment stream", () => {
		const envelope = <T>(type: string, data: T, seq: number) => ({
			id: `e${seq}`,
			type,
			v: 1,
			streamId: "deployment:x",
			seq,
			ts: "2026-11-12T00:00:00.000Z",
			actor: OPERATOR,
			tenant: "acme",
			data,
		});
		const folded = foldDirectDeployment([
			envelope(
				CLOUD_EVENTS.DeploymentRequested,
				{ deploymentId: "x", tenant: "acme", config: {} },
				1,
			),
			envelope(
				CLOUD_EVENTS.DeploymentPlanned,
				{ deploymentId: "x", planHash: "sha256:p", plan },
				2,
			),
			envelope(
				CLOUD_EVENTS.DeploymentDeployed,
				{ deploymentId: "x", setId: "x-set", resourceIds: [] },
				3,
			),
		]);
		expect(folded?.campId).toBe("x");
		expect(folded?.state).toBe("deployed");
		expect(folded?.deployedAtSeq).toBe(3);
		expect(foldDirectDeployment([])).toBeUndefined();
	});
});
