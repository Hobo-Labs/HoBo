import { createSecretKey } from "node:crypto";
import {
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	CD_DEFAULTS,
	CD_STREAMS,
	PromotionState,
	ReasonRecordSchema,
	type SetId,
	SetOrigin,
} from "@hobo/cd-core";
import { normalizeApplicationRelease } from "@hobo/cd-core/ingest";
import { PROMOTION_REASON } from "@hobo/cd-core/promotion";
import { createCdControlApi, isReleaseTrail } from "@hobo/cd-core/service";
import { expect, it, onTestFinished, vi } from "vitest";
import { readApplication } from "../src/cd-application.js";
import { createCdDeliveryCommand } from "../src/cd-delivery-command.js";
import { openProductionController } from "../src/cd-production-controller.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { readYardTrail } from "../src/cd-yard-trail.js";
import { isJsonObject, isJsonString, parseJsonObject } from "../src/json.js";
import { runInput } from "./support/cd-fakes.js";
import { configuration } from "./support/cd-production-controller.js";

import {
	app,
	hash,
	key,
	live,
	retained,
	retainedYard,
	roles,
	source,
	station,
	tenant,
	yardOperator,
} from "./support/cd-yard-fixture.js";

async function yardHome() {
	const home = await mkdtemp(join(tmpdir(), "review-yard-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	return home;
}

it("refuses retained archives with an incomplete service graph or a substituted application version", async () => {
	const initial = await openCdRuntime({
		home: tmpdir(),
		cwd: tmpdir(),
		env: {},
		simulate: true,
	});
	if (!initial.ok) throw new Error("No artifact store");
	const { ctx, cd } = initial.value;
	onTestFinished(() => initial.value.close());
	for (const fault of ["extra-file", "wrong-version"] as const) {
		const { release, files } = retained("1.0.0", fault);
		const normalized = await normalizeApplicationRelease(
			{ release, memberKey: key, payload: { kind: "directory", files } },
			{ tenant, artifacts: cd.artifacts },
			ctx,
		);
		if (!normalized.ok) throw new Error("Invalid release fixture");
		await expect(
			readApplication(normalized.value.manifest, cd.artifacts),
		).rejects.toThrow("Retained Bindle");
	}
});
it("reviews, installs and restores retained Yard assignments without granting or dispatching", async () => {
	const now = Date.UTC(2026, 10, 1);
	vi.useFakeTimers({ toFake: ["Date"], now });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const {
		home,
		topology,
		topologyPath,
		grants,
		grantPath,
		options,
		runtime,
		one,
		two,
	} = await retainedYard(await yardHome(), () => now);
	onTestFinished(() => runtime.close());
	const {
		tenant: _tenant,
		memberKey: _key,
		target: _target,
		os: _os,
		arch: _arch,
		releaseId: _id,
		sourceEvidence: _proof,
		predecessorId: _predecessor,
		revision: _revision,
		...policy
	} = configuration(one.id, one.proof, now);
	policy.credentialRef = "owner://YARD_SITE";
	const yard = {
		app,
		campId: source,
		memberKey: key,
		topologyDigest: hash(topology),
		grantsDigest: hash(grants),
		policy,
	};
	let owner = JSON.stringify({ v: 1, tenant, yard });
	const credentials = {
		async resolve(ref: string) {
			if (ref !== "owner://HOBO_CD_RELEASE_CONTROLLER")
				throw new Error("Unexpected credential");
			return { token: owner };
		},
	};
	const deps = {
		hoboHome: home,
		env: options.env,
		credentialsFor: () => credentials,
	};
	const command = createCdDeliveryCommand(deps);
	const args = ["camp", "enroll"];
	const run = (...items: string[]) =>
		command.run(runInput([...args, ...items], { format: "json" }));
	const preview = async (id: string) => {
		const result = await run(id);
		expect(result).toMatchObject({
			ok: true,
			data: {
				state: "preview",
				reviewDigest: expect.stringMatching(/^sha256:/u),
			},
		});
		expect(JSON.stringify(result)).not.toMatch(
			/credential|owner:\/\/|YARD_SITE|node_modules/u,
		);
		const digest = result.data?.reviewDigest;
		if (!isJsonString(digest)) throw new Error("Missing digest");
		return digest;
	};
	const path = join(home, "release-yard-enrollment.json");
	const read = () => readFile(path, "utf8");
	const controller = () => openProductionController(home, tenant, credentials);
	for (const flags of [{ simulate: true }, { yard: "untrusted.mjs" }])
		expect(await command.run(runInput([...args, one.id], flags))).toMatchObject(
			{ ok: false, status: "usage" },
		);
	expect(
		await createCdDeliveryCommand({ ...deps, remoteOwner: true }).run(
			runInput([...args, one.id]),
		),
	).toMatchObject({ ok: false, status: "usage" });
	expect(await run("restore")).toMatchObject({ ok: false, status: "refused" });
	const marker = join(home, "executed");
	await writeFile(
		topologyPath,
		`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "unexpected");\n${topology}`,
	);
	expect(await run(one.id)).toMatchObject({ ok: false, status: "refused" });
	await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
	await writeFile(topologyPath, topology);
	const first = await preview(one.id);
	await expect(read()).rejects.toMatchObject({ code: "ENOENT" });
	expect(await controller()).toBeUndefined();
	owner = JSON.stringify({
		v: 1,
		tenant,
		yard: { ...yard, policy: { ...policy, generation: 1 } },
	});
	expect(await run(one.id, first)).toMatchObject({
		ok: false,
		status: "refused",
	});
	owner = JSON.stringify({ v: 1, tenant, yard });
	await writeFile(grantPath, `${grants} `);
	expect(await run(one.id, first)).toMatchObject({
		ok: false,
		status: "refused",
	});
	await writeFile(grantPath, grants);
	expect(await run(one.id, first)).toMatchObject({
		ok: true,
		data: {
			state: "installed",
			assignment: {
				releaseId: one.id,
				target: { account: station, project: "shop-link", resourceId: "north" },
			},
		},
	});
	const enrolled = await read();
	expect(enrolled).not.toMatch(/owner:\/\/|secret|policy|credential/iu);
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	expect((await controller())?.runtime.yardEnrollment?.station).toBe(station);
	await writeFile(path, enrolled.replace(one.id, two.id));
	await expect(controller()).rejects.toThrow();
	await writeFile(path, enrolled);
	expect(await run(one.id, first)).toMatchObject({
		ok: false,
		status: "refused",
	});
	expect(await run(one.id)).toMatchObject({
		ok: true,
		data: { state: "unchanged" },
	});
	expect(await read()).toBe(enrolled);
	const clear = await preview("restore");
	expect(await run("restore", clear)).toMatchObject({
		ok: true,
		data: { state: "installed", assignment: null },
	});
	expect(await controller()).toBeUndefined();
	expect(await run(one.id, first)).toMatchObject({
		ok: false,
		status: "refused",
	});
	expect(await run(one.id, await preview(one.id))).toMatchObject({ ok: true });
	const second = await preview(two.id);
	await symlink(path, `${path}.next`);
	expect(await run(two.id, second)).toMatchObject({
		ok: false,
		status: "refused",
	});
	expect(parseJsonObject(await read())).toMatchObject({
		current: { releaseId: one.id },
	});
	await rm(`${path}.next`);
	expect(await run(two.id, second)).toMatchObject({
		ok: true,
		data: { previousRelease: one.id, assignment: { releaseId: two.id } },
	});
	expect(await run("restore", await preview("restore"))).toMatchObject({
		ok: true,
		data: { previousRelease: two.id, assignment: { releaseId: one.id } },
	});
	expect(await runtime.cd.desired.current(source)).toBeUndefined();
	expect(await readFile(grantPath, "utf8")).toBe(grants);
	owner = JSON.stringify({
		v: 1,
		tenant,
		yard: { ...yard, policy: { ...policy, credentialRef: "owner://OTHER" } },
	});
	await expect(controller()).rejects.toThrow();
	owner = JSON.stringify({
		v: 1,
		tenant,
		active: configuration(one.id, one.proof, now),
	});
	expect(await run(two.id)).toMatchObject({ ok: false, status: "refused" });
	expect((await controller())?.runtime.yardEnrollment).toBeUndefined();
});
it("ships a reviewed Bindle through mixed Yard products and recovers a verified historical Set", async () => {
	const time = { now: Date.UTC(2026, 10, 1) };
	const fixture = await retainedYard(await yardHome(), () => time.now);
	const {
		home,
		topology,
		topologyPath,
		grants,
		grantPath,
		options,
		one,
		two,
		three,
	} = fixture;
	const operator = yardOperator(fixture, time);
	const { prepare } = operator;
	onTestFinished(() => operator.runtime.close());
	const show = createCdDeliveryCommand({ hoboHome: home, env: options.env });
	const args = ["camp", "show", source, one.id, key];
	const inspected = await show.run(runInput(args, { format: "json" }));
	expect(inspected).toMatchObject({
		ok: true,
		code: "HOBO_CD_YARD_ASSIGNMENT",
		data: {
			assignment: {
				tenant,
				releaseId: one.id,
				memberKey: key,
				sourceEvidence: one.proof,
				revision: one.version,
				predecessorId: "none",
				os: "portable",
				arch: "universal",
				target: {
					app,
					campId: source,
					provider: "yard",
					account: station,
					project: "shop-link",
					resourceId: "north",
					environment: "candidate",
				},
				selectionJson: JSON.stringify({
					topologyDigest: hash(topology),
					grantsDigest: hash(grants),
					kind: "static",
				}),
			},
		},
	});
	expect(JSON.stringify(inspected)).not.toMatch(
		/credential|owner:\/\/|node_modules|release-yard/u,
	);
	expect(await operator.runtime.cd.desired.current(source)).toBeUndefined();
	for (const flags of [{ yard: "untrusted.mjs" }, { simulate: true }])
		expect(await show.run(runInput(args, flags))).toMatchObject({
			ok: false,
			status: "usage",
		});
	expect(
		await show.run(runInput(["camp", "show", source, one.id, "missing"])),
	).toMatchObject({ ok: false, status: "refused" });
	await writeFile(
		grantPath,
		grants.replace("jade.container/v1", "owner://SENSITIVE"),
	);
	const rejected = await show.run(runInput(args));
	expect(rejected).toMatchObject({ ok: false, status: "refused" });
	expect(JSON.stringify(rejected)).not.toContain("SENSITIVE");
	await writeFile(grantPath, grants);
	const first = await prepare(one, source, "none");
	const submit = await first.reviewed.advance();
	expect(submit.reason).toBe("ACCEPTED");
	await first.reviewed.replay();
	const staged = await first.read();
	if (!staged) throw new Error("Missing source");
	expect(staged.buildId).toBe(one.buildId);
	expect(first.writes).toMatchObject([
		{ physicalId: "north-api", files: ["image.ref"], image: one.image },
		{ physicalId: "north-web", files: ["index.html"] },
	]);
	time.now += CD_DEFAULTS.verificationWindowMs;
	expect((await first.reviewed.advance()).reason).toBe("ACCEPTED");
	expect(
		(await operator.runtime.cd.promotions.list({ campId: source }))[0]?.state,
	).toBe(PromotionState.PROMOTED);
	expect(await first.reviewed.ready(source, key, one.buildId)).toBe(true);
	const second = await prepare(one, live, "none", staged.setId);
	await writeFile(grantPath, grants.replace("shop-link", "wrong"));
	expect((await second.act("execute", "executor", "grant")).reason).not.toBe(
		"ACCEPTED",
	);
	await writeFile(grantPath, grants);
	await writeFile(topologyPath, `${topology}\n`);
	expect((await second.act("execute", "executor", "module")).reason).not.toBe(
		"ACCEPTED",
	);
	await writeFile(topologyPath, topology);
	second.fault("substitute", true);
	expect((await second.act("execute", "executor", "binding")).reason).not.toBe(
		"ACCEPTED",
	);
	second.fault("substitute", false);
	roles.delete("approver");
	expect((await second.act("execute", "executor", "revoked")).reason).not.toBe(
		"ACCEPTED",
	);
	roles.set("approver", "approver");
	expect(await second.read()).toBeUndefined();
	expect(second.writes).toHaveLength(2);
	expect((await second.act("execute", "executor", "ship")).reason).toBe(
		"ACCEPTED",
	);
	const target = await second.read();
	if (!target) throw new Error("Missing target");
	expect(target.buildId).toBe(staged.buildId);
	expect(second.writes).toMatchObject([
		{},
		{},
		{ physicalId: "south-api", image: one.image, build: one.buildId },
		{ physicalId: "south-web", build: one.buildId },
	]);
	const { resources } = (await operator.runtime.cd.desired.resolved(target))
		.plan;
	expect(resources).toMatchObject([
		{
			name: "api",
			productId: "oak.container/v1",
			realizationParameters: {
				yardSource: { setId: staged.setId, productId: "jade.container/v1" },
			},
		},
		{
			name: "application",
			productId: "oak.web/v1",
			realizationParameters: {
				yardSource: { setId: staged.setId, productId: "jade.web/v1" },
			},
		},
	]);
	for (const row of resources) {
		const trail = await readYardTrail(
			operator.runtime.cd.scope.base,
			target,
			row.name,
		);
		expect(trail).toMatchObject([
			{ type: "trail.Planned" },
			{ type: "trail.Validated" },
		]);
	}
	time.now += CD_DEFAULTS.verificationWindowMs;
	expect((await second.act("execute", "executor", "verify")).reason).toBe(
		"ACCEPTED",
	);
	expect(second.writes).toHaveLength(4);
	expect(
		await show.run(runInput(["camp", "show", live, two.id, key])),
	).toMatchObject({
		ok: true,
		data: {
			assignment: {
				predecessorId: target.setId,
				target: { environment: "production", resourceId: "south" },
			},
		},
	});
	const newer = await prepare(two, live, target.setId);
	expect((await newer.act("execute", "executor", "update")).reason).toBe(
		"ACCEPTED",
	);
	const middle = await newer.read();
	if (!middle) throw new Error("Missing successor");
	expect(middle.predecessorSetId).toBe(target.setId);
	expect(newer.writes).toHaveLength(6);
	time.now += CD_DEFAULTS.verificationWindowMs;
	expect((await newer.act("execute", "executor", "verify")).reason).toBe(
		"ACCEPTED",
	);
	const upgrade = await prepare(three, live, middle.setId);
	expect((await upgrade.act("execute", "executor", "update")).reason).toBe(
		"ACCEPTED",
	);
	const latest = await upgrade.read();
	if (!latest) throw new Error("Missing third release");
	expect(latest.predecessorSetId).toBe(middle.setId);
	expect(upgrade.writes).toHaveLength(8);
	for (const [release, setId] of [
		[one, staged.setId],
		[one, middle.setId],
		[three, latest.setId],
	] as const) {
		const before = operator.generation;
		await expect(
			prepare(release, live, latest.setId, undefined, setId),
		).rejects.toThrow("Unreviewable Yard");
		operator.generation = before;
		expect((await operator.runtime.cd.desired.current(live))?.setId).toBe(
			latest.setId,
		);
		expect(upgrade.writes).toHaveLength(8);
	}
	const recovery = await prepare(
		one,
		live,
		latest.setId,
		undefined,
		target.setId,
	);
	expect(
		(await recovery.act("execute", "executor", "unauthorized")).reason,
	).not.toBe("ACCEPTED");
	expect(
		(await recovery.act("recover", "executor", "wrongrole")).reason,
	).not.toBe("ACCEPTED");
	expect(recovery.writes).toHaveLength(8);
	recovery.fault("substitute", true);
	expect(
		(await recovery.act("recover", "responder", "changed")).reason,
	).not.toBe("ACCEPTED");
	recovery.fault("substitute", false);
	expect(recovery.writes).toHaveLength(8);
	const hold = async () => {
		const claims = CD_STREAMS.campExecution(live);
		let expectedSeq = 0;
		for await (const event of operator.runtime.store.read(claims))
			expectedSeq = event.seq;
		await operator.runtime.store.append(
			claims,
			[
				{
					type: "saga.Started",
					data: { sagaId: "other" },
					meta: {
						campExecutionOperation: "promotion:other",
						campExecutionExpiresAtMs: time.now + CD_DEFAULTS.leaseTtlMs,
					},
				},
			],
			{ expectedSeq, actor: operator.runtime.ctx.principal, tenant },
		);
	};
	await hold();
	expect((await recovery.act("recover", "responder", "held")).reason).toBe(
		"ACCEPTED",
	);
	expect((await recovery.read())?.setId).toBe(latest.setId);
	expect(recovery.writes).toHaveLength(8);
	time.now += CD_DEFAULTS.leaseTtlMs;
	const uncertain = vi
		.spyOn(operator.runtime.cd.promotions, "rollback")
		.mockResolvedValueOnce({
			ok: false,
			reasons: [
				create(ReasonRecordSchema, {
					code: PROMOTION_REASON.contractUncertain,
				}),
			],
		});
	expect((await recovery.reviewed.advance()).reason).toBe("ACCEPTED");
	expect(uncertain).toHaveBeenCalledOnce();
	expect((await recovery.read())?.setId).toBe(latest.setId);
	expect(recovery.writes).toHaveLength(8);
	uncertain.mockRestore();
	expect((await recovery.reviewed.advance()).reason).toBe("ACCEPTED");
	await recovery.reviewed.replay();
	const restored = await recovery.read();
	expect(restored).toMatchObject({
		origin: SetOrigin.ROLLBACK,
		buildId: one.buildId,
		planHash: target.planHash,
		predecessorSetId: latest.setId,
	});
	expect(recovery.writes.slice(-2)).toMatchObject([
		{ physicalId: "south-api", image: one.image },
		{ physicalId: "south-web", build: one.buildId },
	]);

	const projection = createCdControlApi({
		cd: operator.runtime.cd,
		store: operator.runtime.store,
		tenant,
		now: operator.runtime.ctx.now,
		releaseReads: {
			cursorKey: createSecretKey(Buffer.alloc(32)),
			async authenticate() {
				return { apps: [app], ctx: operator.runtime.ctx };
			},
		},
	});
	const page = await projection.handle(
		{
			method: "GET",
			headers: {},
			path: `/v1/cd/releases/${one.id}`,
			body: new Uint8Array(),
		},
		new AbortController().signal,
	);
	expect(page.status).toBe(200);
	if (!(page.body instanceof Uint8Array))
		throw new Error("Expected release projection");
	const pageData = parseJsonObject(new TextDecoder().decode(page.body));
	const trailView = isJsonObject(pageData.value)
		? pageData.value.trails
		: undefined;
	if (!Array.isArray(trailView) || !trailView.every(isReleaseTrail))
		throw new Error("Invalid Yard Trail projection");
	expect(trailView).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "gate.decided",
				reason: "allow",
				gateDecisionId: expect.any(String),
			}),
			expect.objectContaining({
				type: "deployment.Converged",
				setId: target.setId,
			}),
			expect.objectContaining({
				type: "trail.Planned",
				service: "application",
				dependsOn: ["api"],
				sourceCamp: source,
				sourceSetId: staged.setId,
				setId: target.setId,
			}),
			expect.objectContaining({
				type: "trail.Validated",
				service: "api",
				setId: target.setId,
				provider: "oak",
				productId: "oak.container/v1",
			}),
			expect.objectContaining({
				type: "recovery.applied",
				setId: restored?.setId,
				predecessorSetId: latest.setId,
			}),
		]),
	);
	expect(JSON.stringify(trailView)).not.toContain(two.buildId);
	recovery.fault("mismatch", true);
	expect((await recovery.act("recover", "responder", "drift")).reason).not.toBe(
		"ACCEPTED",
	);
	expect(recovery.writes).toHaveLength(10);
	expect(recovery.state.builds).toBe(0);
	recovery.fault("mismatch", false);
	if (!restored) throw new Error("No restored Set");
	expect(restored.setId).not.toBe(target.setId);
	expect(
		(await operator.runtime.cd.desired.history(live)).map((s) => s.setId),
	).toEqual([restored.setId, latest.setId, middle.setId, target.setId]);
	for (const row of resources) {
		expect(
			await readYardTrail(operator.runtime.cd.scope.base, restored, row.name),
		).toMatchObject([
			{
				type: "trail.Planned",
				data: { from: { setId: latest.setId }, to: { build: one.buildId } },
			},
			{ type: "trail.Validated" },
		]);
	}
	const stale = await prepare(one, live, restored.setId, staged.setId);
	expect(await stale.subject()).toBeDefined();
	const openAnother = async () => {
		const another = await openCdRuntime({
			...options,
			env: { ...options.env, HOBO_CD_APPLICATION_TARGETS: grantPath },
			topologyFiles: [topologyPath],
			store: operator.runtime.store,
		});
		if (!another.ok) throw new Error(JSON.stringify(another.reasons));
		return another.value;
	};
	const another = await openAnother();
	try {
		const { cd, ctx } = another;
		const changed = await cd.promotions.promote(
			{
				buildId: two.buildId,
				targets: [source],
				idempotencyKey: "another-owner-deployment",
			},
			ctx,
		);
		expect(changed.ok).toBe(true);
		await cd.promotions.tick(ctx);
		expect(await cd.desired.current(source)).toMatchObject({
			buildId: two.buildId,
		});
	} finally {
		await another.close();
	}
	expect(await stale.subject()).toBeUndefined();
	expect((await stale.act("execute", "executor", "stale")).reason).not.toBe(
		"ACCEPTED",
	);
	expect(stale.writes).toHaveLength(10);
	expect((await stale.read())?.setId).toBe(restored.setId);

	operator.generation -= 1;
	const overtaken = await prepare(
		one,
		live,
		restored.setId,
		undefined,
		target.setId,
	);
	await hold();
	expect((await overtaken.act("recover", "responder", "wait")).reason).toBe(
		"ACCEPTED",
	);
	time.now += CD_DEFAULTS.leaseTtlMs;
	const holder = await openAnother();
	const other = await holder.cd.promotions.rollback(
		{
			campId: live,
			toSetId: middle.setId as SetId,
			expectedCurrentSetId: restored.setId as SetId,
			reason: "another owner",
			idempotencyKey: "another-owner-rollback",
		},
		holder.ctx,
	);
	await holder.close();
	expect(other).toMatchObject({ ok: true });
	const ended = await overtaken.act("recover", "responder", "ended");
	expect(ended.reason).toBe("STALE_PLAN");
	const moved = await overtaken.read();
	if (!moved) throw new Error("Missing Set of another owner");
	expect(moved.buildId).toBe(middle.buildId);
	const renewed = await prepare(
		one,
		live,
		moved.setId,
		undefined,
		target.setId,
	);
	expect((await renewed.act("recover", "responder", "renewed")).reason).toBe(
		"ACCEPTED",
	);
	expect((await renewed.read())?.buildId).toBe(one.buildId);
}, 180_000);
