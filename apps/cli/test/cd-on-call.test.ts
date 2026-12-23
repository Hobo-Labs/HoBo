import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CampId,
	CampManagement,
	type CdContext,
	type CredentialResolver,
} from "@hobo/cd-core";
import type { HttpTransport, JsonObject } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { composeCdHost } from "../src/cd-host.js";
import {
	onCallCredentialWarning,
	onCallStoreCredentials,
} from "../src/cd-on-call.js";
import { lazyOwnerCredentials } from "../src/cd-owner-credentials.js";
import { openCdRuntime } from "../src/cd-runtime.js";

const ENV = {
	HOBO_CD_PAGERDUTY_SERVICE_ID: "PSERVICE1",
	HOBO_CD_PAGERDUTY_CREDENTIAL_REF: "owner://PAGERDUTY_TEST",
	HOBO_CD_PAGERDUTY_FROM_REF: "owner://PAGERDUTY_FROM_TEST",
	HOBO_CD_ON_CALL_ROTATION_ID: "PPOLICY01",
};
const START = Date.UTC(2026, 11, 23, 12);

function pagerDuty() {
	const assigned: string[] = [];
	const hosts = new Set<string>();
	const incident = {
		id: "PINC1",
		status: "triggered",
		last_status_change_by: { id: "PSERVICE1", type: "service_reference" },
	};
	const http: HttpTransport = async ({ method, url, body }) => {
		const { host, pathname } = new URL(url);
		hosts.add(host);
		const answer = (status: number, value: JsonObject) => ({
			status,
			headers: {},
			body: JSON.stringify(value),
		});
		if (body)
			assigned.push(JSON.parse(body).incident.assignments[0].assignee.id);
		if (method === "POST") return answer(201, { incident });
		if (pathname === "/oncalls")
			return answer(200, {
				more: false,
				oncalls: ["PADA0001", "PGRACE01"].map((id, index) => ({
					user: { id, type: "user_reference" },
					escalation_level: index + 1,
				})),
			});
		if (pathname === "/incidents")
			return answer(200, { more: false, incidents: [] });
		if (pathname.endsWith("/log_entries"))
			return answer(200, { more: false, log_entries: [] });
		return answer(200, { incident });
	};
	return { http, assigned, hosts };
}

type Runtime = Extract<
	Awaited<ReturnType<typeof openCdRuntime>>,
	{ ok: true }
>["value"];

async function open(
	env: Readonly<Record<string, string>>,
	simulate = false,
	credentials: CredentialResolver = {
		resolve: async () => ({ token: "synthetic" }),
	},
) {
	const home = await mkdtemp(join(tmpdir(), "cd-on-call-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const clock = { ms: START };
	const provider = pagerDuty();
	const opened = await openCdRuntime({
		env,
		home,
		cwd: home,
		simulate,
		now: () => clock.ms,
		http: provider.http,
		credentials,
	});
	if (opened.ok) onTestFinished(() => opened.value.close());
	return { opened, clock, provider };
}

const PAGE = {
	channel: "on-call",
	subject: "promotion-1/prod",
	body: { idempotencyKey: "hook-1" },
};

it("pages from a notification and escalates from the service host", async () => {
	const { opened, clock, provider } = await open(ENV);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const runtime = opened.value;
	await runtime.cd.scope.notify.notify(PAGE, runtime.ctx);
	expect(provider.assigned).toEqual(["PADA0001"]);

	clock.ms += 300_000;
	const host = await composeCdHost({ runtime, holderId: "test" });
	await host.service.tick();
	expect(provider.assigned).toEqual(["PADA0001", "PGRACE01"]);
	expect([...provider.hosts]).toEqual(["api.pagerduty.com"]);
});

it("escalates in a host pass that has no Camp to reconcile", async () => {
	const { opened, clock, provider } = await open(ENV);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const runtime = opened.value;
	await runtime.cd.scope.notify.notify(PAGE, runtime.ctx);
	clock.ms += 300_000;
	const host = await composeCdHost({ runtime, holderId: "test" });
	await host.pass();
	expect(provider.assigned).toEqual(["PADA0001", "PGRACE01"]);
});

async function pagedHost(
	input: Readonly<{
		reconcileOnce: () => Promise<{ reasons: { message: string }[] }>;
		tick?: (ctx: CdContext) => Promise<void>;
		passDeadlineMs?: number;
	}>,
) {
	const { opened, clock, provider } = await open(ENV);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const runtime = opened.value;
	const { escalations } = runtime;
	if (!escalations) throw new Error("paging is off");
	await runtime.cd.scope.notify.notify(PAGE, runtime.ctx);
	clock.ms += 300_000;
	const camp = {
		campId: "edge/prod" as CampId,
		yardId: "edge",
		stationId: "station",
		provider: "vercel",
		regions: ["us-east-1"],
		envType: "production",
		labels: {},
		management: CampManagement.MANAGED,
	};
	const paged: Runtime = {
		...runtime,
		cd: {
			...runtime.cd,
			topology: { camps: async () => [camp], camp: async () => camp },
		},
		conductor: () =>
			({
				reconcilerId: "test-reconciler",
				mode: 0,
				run: async () => {},
				reconcileOnce: input.reconcileOnce,
			}) as never,
		escalations: { ...escalations, tick: input.tick ?? escalations.tick },
	};
	const host = await composeCdHost({
		runtime: paged,
		holderId: "test",
		...(input.passDeadlineMs === undefined
			? undefined
			: { passDeadlineMs: input.passDeadlineMs }),
	});
	async function counted() {
		const types: string[] = [];
		for await (const event of runtime.store.read(
			`${runtime.config.tenant}:cd-host-pass`,
		))
			types.push(event.type);
		return types;
	}
	return { host, provider, counted };
}

const refuse = async () => {
	throw new Error("the provider refused");
};

it("escalates when the Camp fails to reconcile", async () => {
	const { host, provider } = await pagedHost({ reconcileOnce: refuse });
	const report = await host.pass();
	expect(report.reconciled).toMatchObject([
		{ ok: false, detail: "the provider refused" },
	]);
	expect(report.escalations).toBeUndefined();
	expect(provider.assigned).toEqual(["PADA0001", "PGRACE01"]);
});

it("does not count a pass whose escalation failed", async () => {
	let ticks = 0;
	const { host, counted } = await pagedHost({
		reconcileOnce: async () => ({ reasons: [] }),
		tick: async () => {
			ticks += 1;
			if (ticks === 1) throw new Error("PagerDuty is down");
		},
	});
	const failed = await host.pass();
	expect(failed).toMatchObject({
		escalations: "failed",
		reconciled: [{ ok: true }],
	});
	expect(failed.tick.steps.every((step) => step.ok)).toBe(true);
	expect(await counted()).toEqual([]);
	expect((await host.pass()).escalations).toBeUndefined();
	expect(await counted()).toHaveLength(1);
});

it("reconciles and tries again when an escalation never settles", async () => {
	let ticks = 0;
	const { host } = await pagedHost({
		reconcileOnce: refuse,
		passDeadlineMs: 4_000,
		tick: () => {
			ticks += 1;
			return ticks === 1 ? new Promise(() => {}) : Promise.resolve();
		},
	});
	expect(await host.pass()).toMatchObject({
		escalations: "failed",
		reconciled: [{ ok: false }],
	});
	expect((await host.pass()).escalations).toBeUndefined();
	expect(ticks).toBe(2);
});

it("pages nobody when it simulates or when the channel is another one", async () => {
	for (const [simulate, channel] of [
		[true, "on-call"],
		[false, "ops"],
	] as const) {
		const { opened, provider } = await open(ENV, simulate);
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		const { cd, ctx } = opened.value;
		await cd.scope.notify.notify({ ...PAGE, channel }, ctx);
		expect(provider.assigned).toEqual([]);
	}
});

it.each([
	{ ...ENV, HOBO_CD_ON_CALL_ROTATION_ID: "" },
	{ ...ENV, HOBO_CD_ON_CALL_ROTATION_ID: "primary" },
	{ ...ENV, HOBO_CD_ON_CALL_MAX_ROUNDS: "many" },
	{ ...ENV, HOBO_CD_PAGERDUTY_FROM_REF: "" },
	{ HOBO_CD_ON_CALL_ROTATION_ID: "PPOLICY01" },
])("refuses an incomplete on-call setup: %o", async (env) => {
	const { opened } = await open(env, true);
	expect(opened.ok).toBe(false);
	if (!opened.ok)
		expect(opened.reasons.map((reason) => reason.code)).toEqual([
			"cd-on-call-invalid",
		]);
});

function ownerStore(state: { established: boolean }) {
	const read: string[] = [];
	const clock = { ms: START };
	const owner = lazyOwnerCredentials(
		{ cwd: "project", env: {} },
		{
			now: () => clock.ms,
			sessions: {
				establish: async () =>
					state.established
						? { status: "established", store: "Infisical" }
						: { status: "unchosen" },
				status: () =>
					state.established
						? { established: true, store: "Infisical" }
						: { established: false },
				credentials: () => ({
					async resolve(ref) {
						if (!state.established) throw new Error("no session");
						read.push(ref);
						return { token: "synthetic" };
					},
				}),
				close: async () => {},
			},
		},
	);
	return { owner, read, clock };
}

const escalationStep = (host: Awaited<ReturnType<typeof composeCdHost>>) =>
	host.service.health().checks.find(({ name }) => name === "step:escalations");

it("keeps a page while the owner's store is closed and sends it once it opens", async () => {
	const state = { established: false };
	const { owner, read, clock: signIn } = ownerStore(state);
	const { opened, clock, provider } = await open(ENV, false, owner.credentials);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const runtime = opened.value;
	const host = await composeCdHost({ runtime, holderId: "test" });
	await host.service.tick();
	expect(escalationStep(host)).toMatchObject({
		ok: false,
		detail: expect.stringContaining("cannot read its PagerDuty credentials"),
	});
	await runtime.cd.scope.notify.notify(PAGE, runtime.ctx);
	expect(provider.assigned).toEqual([]);

	state.established = true;
	clock.ms += 60_000;
	signIn.ms += 60_000;
	await host.service.tick();
	expect(provider.assigned).toEqual(["PADA0001"]);
	expect(escalationStep(host)).toMatchObject({ ok: true });
	expect(new Set(read)).toEqual(
		new Set([
			ENV.HOBO_CD_PAGERDUTY_CREDENTIAL_REF,
			ENV.HOBO_CD_PAGERDUTY_FROM_REF,
		]),
	);
});

it("does not report paging as working while the first credential check is pending", async () => {
	const reads: ((value: { token?: string }) => void)[] = [];
	const { opened } = await open(ENV, false, {
		resolve: () => new Promise((settle) => reads.push(settle)),
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { escalations, ctx } = opened.value;
	const ticks = Promise.allSettled([
		escalations?.tick(ctx),
		escalations?.tick(ctx),
	]);
	await vi.waitFor(() => expect(reads).toHaveLength(1));
	reads[0]?.({});
	expect((await ticks).map(({ status }) => status)).toEqual([
		"rejected",
		"rejected",
	]);
});

it("checks the credentials of an idle host once a minute", async () => {
	const { owner, read } = ownerStore({ established: true });
	const { opened, clock } = await open(ENV, false, owner.credentials);
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const host = await composeCdHost({
		runtime: opened.value,
		holderId: "test",
	});
	await host.service.tick();
	await host.service.tick();
	expect(read).toHaveLength(2);
	clock.ms += 60_000;
	await host.service.tick();
	expect(read).toHaveLength(4);
});

it("warns at startup only when paging is set and its credentials are unreadable", async () => {
	const closed = ownerStore({ established: false }).owner.credentials;
	const opened = ownerStore({ established: true }).owner.credentials;
	expect(await onCallCredentialWarning(ENV, closed)).toContain(
		"cannot read its PagerDuty credentials",
	);
	expect(await onCallCredentialWarning(ENV, opened)).toBeUndefined();
	expect(await onCallCredentialWarning({}, closed)).toBeUndefined();
});

it("reads the paging references from an opened store", async () => {
	const port = createMemorySecretsPort();
	await port.put("PAGERDUTY_TEST", "synthetic");
	const credentials = onCallStoreCredentials(ENV, { port });
	expect(
		await credentials?.resolve(ENV.HOBO_CD_PAGERDUTY_CREDENTIAL_REF, "test"),
	).toEqual({ token: "synthetic" });
	await expect(
		credentials?.resolve(ENV.HOBO_CD_PAGERDUTY_FROM_REF, "test"),
	).rejects.toMatchObject({ reason: "not-in-store" });
	expect(onCallStoreCredentials({}, { port })).toBeUndefined();
});
