import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	EnrollmentState,
	ReconcileObservationRecordSchema,
	ReconcilerRecordSchema,
	ReconcileStatus,
	SetOrigin,
	SetRecordSchema,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createReleaseContentRoute,
	parseLease,
	type ReleaseContentRequest,
} from "@hobo/cd-core/feed";
import { planIdentity, releaseTargetId } from "@hobo/cd-core/promotion";
import {
	parseReleaseActionRequest,
	type ReleaseActionIntent,
} from "@hobo/cd-core/service";
import type { RegistrySourceTransport } from "@hobo/cd-core/sources";
import { createResolvedDeploymentSet } from "@hobo/control-plane";
import { expect, it, type TestContext } from "vitest";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
} from "../src/cd-application.js";
import {
	machineIsServing,
	reconcileEnrolledMachine,
} from "../src/cd-machine-station.js";
import {
	consumeMachineRange,
	machineTransfer,
} from "../src/cd-machine-transfer.js";
import { yardDestination } from "../src/cd-production-yard.js";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { openCdStore } from "../src/cd-store.js";
import { hasYardValidation } from "../src/cd-yard-trail.js";
import { configuration } from "./support/cd-production-controller.js";
import { releaseFixture } from "./support/cd-release-inputs.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const tenant = "local",
	campId = "west",
	setId = `set_${"a".repeat(32)}`;
const machine = {
	reconcilerId: "machine-eu",
	keyThumbprint: "a".repeat(43),
	origin: "https://machine.example.org",
};
const agent: CdContext = {
	tenant,
	principal: { kind: "agent", id: machine.reconcilerId },
	now: () => 100,
};
const bytes = Uint8Array.of(0, 128, 255, 65);
const file = {
	path: "assets/item 1.bin",
	size: bytes.length,
	digest: sha256Digest(bytes),
};
const pin = {
	station: "station",
	junction: "junction",
	yard: "edge",
	provider: APPLICATION_PROVIDER,
	productId: APPLICATION_PORT,
	binding: "application",
	configurationDigest: hash("config"),
	service: "shop",
	kind: "static" as const,
	freight: hash("freight"),
	artifactDigest: hash("package"),
};
const review = { machine, pin, files: [file] };
function lease(reconcilerId: string, fence: string) {
	const result = parseLease({
		campId,
		reconcilerId,
		holderId: `holder-${reconcilerId}`,
		fence,
		expiresAtMs: Number.MAX_SAFE_INTEGER,
	});
	if (!result.ok) throw new Error("Invalid test lease");
	return result.value;
}
async function directory(context: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "hobo-machine-station-"));
	context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}
async function fixture(context: TestContext) {
	const result = await releaseFixture(await directory(context), "npm");
	context.onTestFinished(() => result.runtime.close());
	return result;
}

it("atomically enforces both transfer limits per Set across a Station restart", async (context) => {
	const path = join(await directory(context), "journal.sqlite");
	const open = () => openCdStore({ backend: "sqlite", path }, agent);
	let db = await open();
	context.onTestFinished(() => db.close());
	const request: ReleaseContentRequest = {
		tenant,
		campId,
		setId,
		releaseId: hash("release"),
		reconcilerId: machine.reconcilerId,
		keyThumbprint: machine.keyThumbprint,
		freightId: pin.freight,
		...file,
		offset: 0,
		length: 1,
	};
	const empty = {
		...request,
		setId: "empty-set",
		size: 0,
		digest: hash(""),
		length: 0,
	};
	async function seed(
		scope: ReleaseContentRequest,
		count: number,
		total: number,
	) {
		const stream =
			"cd-machine-transfer-" +
			planIdentity([
				tenant,
				campId,
				scope.setId,
				scope.releaseId,
				scope.reconcilerId,
				scope.keyThumbprint,
			]);
		for (let expectedSeq = 0; expectedSeq < count; expectedSeq += 256) {
			const length = Math.min(256, count - expectedSeq);
			await db.store.append(
				stream,
				Array.from({ length }, () => ({
					type: "release.MachineRangeCharged",
					data: { bytes: total },
				})),
				{ tenant, actor: agent.principal, expectedSeq },
			);
		}
	}
	await seed(request, 1, 10 * 256 * 1024 * 1024 - 2);
	await seed(empty, 16382, 0);
	for (const scope of [request, empty]) {
		const results = await Promise.all(
			Array.from({ length: 6 }, () =>
				consumeMachineRange(db.store, scope, agent),
			),
		);
		expect(results.filter(Boolean)).toHaveLength(2);
	}
	await db.close();
	db = await open();
	for (const scope of [request, empty])
		expect(await consumeMachineRange(db.store, scope, agent)).toBe(false);
	const next = { ...request, setId: "next-set" };
	expect(
		await consumeMachineRange(db.store, next, { ...agent, tenant: "other" }),
	).toBe(false);
	expect(await consumeMachineRange(db.store, next, agent)).toBe(true);
});

function origin(
	asset: () => Response = () => new Response(bytes),
	after = pin.freight,
	before = pin.freight,
) {
	const paths: string[] = [];
	const transport: RegistrySourceTransport = {
		resolve: async () => ["93.184.216.34"],
		async get({ url, headers }) {
			const target = new URL(url);
			expect(target.origin).toBe(machine.origin);
			expect(headers).toMatchObject({
				"accept-encoding": "identity",
				"cache-control": "no-cache",
			});
			paths.push(target.pathname);
			if (target.pathname !== "/healthz") return asset();
			return new Response("ok", {
				headers: { "x-hobo-freight": paths.length === 1 ? before : after },
			});
		},
		async uploadPack() {
			throw new Error("Unexpected write");
		},
	};
	return { paths, transport };
}
it("brackets binary asset verification with Freight checks and refuses redirected or transformed bytes", async () => {
	const verify = ({ transport }: ReturnType<typeof origin>) =>
		machineIsServing(review, new AbortController().signal, transport);
	const good = origin();
	expect(await verify(good)).toBe(true);
	expect(good.paths).toEqual(["/healthz", "/assets/item%201.bin", "/healthz"]);
	const stale = origin(undefined, pin.freight, hash("stale"));
	expect(await verify(stale)).toBe(false);
	expect(stale.paths).toEqual(["/healthz"]);
	expect(await verify(origin(undefined, hash("moved")))).toBe(false);
	expect(
		await verify(origin(() => new Response(Uint8Array.of(0, 128, 0, 65)))),
	).toBe(false);
	for (const bad of [
		origin(() => Response.redirect("https://other.example.org/")),
		origin(
			() => new Response(bytes, { headers: { "content-encoding": "gzip" } }),
		),
	]) {
		await expect(verify(bad)).rejects.toThrow("Source read refused");
		expect(bad.paths).toEqual(["/healthz", "/assets/item%201.bin"]);
	}
});

it("waits only for a matching enrolled download until release or lease expiry", () => {
	const input = configuration(hash("release"), hash("source"), 100);
	const transfer = machineTransfer([{ input, machine }]);
	const active = {
		reconcilerId: machine.reconcilerId,
		keyThumbprint: machine.keyThumbprint,
		expiresAtMs: 200,
	};
	const changed = transfer.authority.leaseChanged;
	if (!changed) throw new Error("Missing transfer lease observer");
	expect(transfer.downloading(100)).toBe(false);
	changed("foreign", active);
	changed(campId, { ...active, keyThumbprint: "b".repeat(43) });
	expect(transfer.downloading(100)).toBe(false);
	changed(campId, active);
	expect(transfer.downloading(100)).toBe(true);
	changed(campId, undefined);
	expect(transfer.downloading(100)).toBe(false);
	changed(campId, active);
	expect(transfer.downloading(200)).toBe(false);
});

it("serves only the granted, retained file from the current Set and reauthorizes each offline read", async (context) => {
	const { runtime, state, id, submit } = await fixture(context);
	const { ctx, cd } = runtime;
	const releaseId = parseDigest(id);
	if (!releaseId || !(await submit()).ok)
		throw new Error("Invalid release fixture");
	const staged = await stageReleaseApplication(runtime, id, "web");
	if (!staged.ok) throw new Error(JSON.stringify(staged.reasons));
	const { application, binding } = staged.value;
	const [path] = application.spec.files;
	const asset = path && application.files.get(path);
	if (!asset || !path) throw new Error("Missing retained file");
	state.offline = true;
	const operations = state.operations;
	const input = configuration(id, hash("source"), ctx.now());
	input.target.provider = "yard";
	input.predecessorId = "none";
	input.selectionJson = JSON.stringify({
		machine,
		kind: "static",
		topologyDigest: hash("topology"),
		grantsDigest: hash("grants"),
	});
	const { yard } = yardDestination(input);
	if (!yard.machine) throw new Error("Missing machine assignment");
	const transfer = machineTransfer([{ input, machine: yard.machine }]);
	const planDigest = hash("plan"),
		targetId = releaseTargetId(input.target);
	const request = parseReleaseActionRequest({
		v: 1,
		verb: "execute",
		subjectId: id,
		app: input.target.app,
		params: { planDigest },
		expectedVersion: 2,
		reason: "Scheduled rollout",
		idempotencyKey: "job-1",
	});
	if (!request) throw new Error("Invalid release request");
	const command: ReleaseActionIntent = {
		operationId: hash("operation"),
		requestDigest: hash("body"),
		request,
		subject: {
			operation: "deploy",
			state: "ready",
			stepId: input.stepId,
			version: 2,
			subjectId: id,
			tenant,
			app: input.target.app,
			targetId,
			planDigest,
			generation: 0,
			expiresAt: input.expiresAt,
		},
	};
	let approved = targetId;
	transfer.bind(runtime, {
		authorizeContent: async () => ({
			memberKey: input.memberKey,
			targetId: approved,
			operationId: command.operationId,
			planDigest,
			expiresAt: input.expiresAt,
			decision: {
				allowed: true,
				reason: "AUTHORIZED",
				decisionId: hash("decision"),
			},
		}),
	});
	transfer.attach({
		authorizeContent: async (scope) => transfer.content(command, scope, ctx),
	});
	const record = create(ReconcilerRecordSchema, {
		reconcilerId: machine.reconcilerId,
		keyThumbprint: machine.keyThumbprint,
		campIds: [campId],
		enrollment: EnrollmentState.ACCEPTED,
	});
	const set = create(SetRecordSchema, {
		tenant,
		campId,
		setId,
		freightId: binding.freightId,
	});
	let latest = set,
		held = true;
	const route = createReleaseContentRoute(
		{
			...cd.scope.base,
			artifacts: cd.artifacts,
			posture: cd.posture,
			topology: cd.topology,
			inventory: cd.inventory,
			enrollment: { ...cd.enrollment, active: async () => true },
			desired: { ...cd.desired, current: async () => latest },
			releaseContent: transfer.authority,
		},
		async () => (held ? lease(machine.reconcilerId, "1") : undefined),
	);
	const body = {
		tenant,
		campId,
		setId,
		releaseId,
		path,
		size: asset.length,
		digest: sha256Digest(asset),
		offset: 1,
		length: 3,
	};
	const signal = new AbortController().signal;
	const grant = await route(record, body, true, signal);
	expect(grant?.capability).toMatch(/^[a-f0-9]{64}$/u);
	const read = () => route(record, { ...body, ...grant }, false, signal);
	expect(await read()).toEqual({
		offset: 1,
		content: Buffer.from(asset.subarray(1, 4)).toString("base64"),
	});
	for (const change of [
		{ path: "other.html" },
		{ size: asset.length + 1 },
		{ digest: hash("other") },
	]) {
		expect(
			await route(record, { ...body, ...change }, true, signal),
		).toBeUndefined();
	}
	expect(
		await route(
			{ ...record, keyThumbprint: "b".repeat(43) },
			body,
			true,
			signal,
		),
	).toBeUndefined();
	latest = { ...set, setId: "next" };
	expect(await read()).toBeUndefined();
	latest = { ...set, freightId: "other" };
	expect(await route(record, body, true, signal)).toBeUndefined();
	latest = set;
	held = false;
	expect(await read()).toBeUndefined();
	held = true;
	approved = hash("another target");
	expect(await read()).toBeUndefined();
	approved = targetId;
	state.authorized = false;
	expect(await read()).toBeUndefined();
	expect(state.operations).toBe(operations);
	state.authorized = true;
	state.offline = false;
	state.referenceOnly = true;
	expect(await stageReleaseApplication(runtime, id, "web")).toMatchObject({
		ok: true,
		value: { retention: { mode: "reference" } },
	});
	expect(await route(record, body, true, signal)).toBeUndefined();
});

it("validates the Yard Trail only after an enrolled installation report and an uninterrupted Station check", async (context) => {
	const {
		runtime: { cd, ctx },
	} = await fixture(context);
	const resolved = createResolvedDeploymentSet({
		tenant,
		campId,
		setId,
		environment: "candidate",
		plan: {
			schema: "hobo.deployment-plan/v1",
			objective: "reviewed application",
			dependencyOrder: ["application"],
			resources: [
				{
					name: "application",
					port: "compute",
					provider: pin.provider,
					productId: pin.productId,
					deps: [],
					realizationParameters: { yardBinding: pin },
				},
			],
		},
		matches: [],
		gatekeeper: {
			decision: "allow",
			gatekeeperDecisionId: "gate",
			obligations: [],
			decidedAt: new Date(ctx.now()).toISOString(),
		},
	});
	const set = create(SetRecordSchema, {
		tenant,
		campId,
		setId,
		freightId: pin.freight,
		planHash: resolved.planHash,
		gateDecisionId: "gate",
		origin: SetOrigin.PROMOTION,
	});
	const installed = create(ReconcileObservationRecordSchema, {
		setId,
		campId,
		reconcilerId: machine.reconcilerId,
		fenceToken: "1",
		status: ReconcileStatus.CONVERGED,
		resources: [
			{
				resource: "application",
				kind: "installed",
				physicalId: pin.freight,
				healthy: false,
			},
		],
	});
	let report = installed,
		latest = set,
		accepted = true;
	const host = {
		cd: {
			...cd,
			desired: {
				...cd.desired,
				resolved: async () => resolved,
				current: async () => latest,
				status: async () => report,
			},
			enrollment: {
				...cd.enrollment,
				active: async (
					record: Pick<typeof machine, "reconcilerId" | "keyThumbprint">,
				) =>
					accepted &&
					record.reconcilerId === machine.reconcilerId &&
					record.keyThumbprint === machine.keyThumbprint,
			},
		},
	};
	const { paths, transport } = origin();
	const guards: number[] = [];
	const run = (duringCheck?: () => void) =>
		reconcileEnrolledMachine(
			host,
			review,
			set,
			lease("controller", "2"),
			ctx,
			async () => {
				guards.push(paths.length);
				if (guards.length % 2 === 0) duringCheck?.();
			},
			transport,
		);
	const validated = () => hasYardValidation(cd.scope.base, set, pin.freight);
	report = { ...installed, setId: "previous" };
	expect(await run()).toBe("pending");
	for (const change of [
		{ reconcilerId: "other" },
		{ fenceToken: "2" },
		{ resources: installed.resources.map((r) => ({ ...r, healthy: true })) },
	]) {
		report = { ...installed, ...change };
		expect(await run()).toBe("breach");
	}
	expect(paths).toEqual([]);
	report = installed;
	await expect(
		run(() => {
			latest = { ...set, setId: "next" };
		}),
	).rejects.toThrow("assignment unavailable");
	latest = set;
	await expect(
		run(() => {
			accepted = false;
		}),
	).rejects.toThrow("assignment unavailable");
	accepted = true;
	await expect(
		run(() => {
			report = { ...installed, fenceToken: "3" };
		}),
	).rejects.toThrow("assignment unavailable");
	expect(await validated()).toBe(false);
	report = installed;
	guards.length = 0;
	paths.length = 0;
	expect(await run()).toBe("verified");
	expect(guards).toEqual([0, 3]);
	expect(await validated()).toBe(true);
});
