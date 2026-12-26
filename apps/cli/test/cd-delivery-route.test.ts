import { createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import {
	BuildRecordSchema,
	CD_EVENTS,
	CD_STREAMS,
	PromotionRecordSchema,
	PromotionState,
} from "@hobo/cd-core";
import type { ReleaseActionRole } from "@hobo/cd-core/service";
import { expect, it, onTestFinished } from "vitest";
import {
	type CdReleaseSession,
	composeReleaseOperators,
} from "../src/cd-operators.js";
import { openCdRuntime } from "../src/cd-runtime.js";

type DeliveryRequest = Readonly<{ verb: string; id: string; reason?: string }>;
const tenant = "acme";
const app = "acme/web";
const buildId = `sha256:${"b".repeat(64)}`;
const promotionId = "promo_0123456789abcdef01234567";
const session = (
	principal: CdReleaseSession["principal"],
	apps: readonly string[],
): CdReleaseSession => ({
	tenant,
	kind: "bearer",
	audience: "cd-operator",
	principal,
	apps,
});

async function operatorMount() {
	const cwd = await mkdtemp(join(tmpdir(), "hobo-cd-delivery-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const opened = await openCdRuntime({
		cwd,
		home: cwd,
		env: { HOBO_TENANT: tenant, XDG_STATE_HOME: join(cwd, "state") },
		simulate: true,
	});
	if (!opened.ok) throw new Error("No local runtime");
	const runtime = opened.value;
	onTestFinished(() => runtime.close());
	for (const [stream, type, data] of [
		[
			CD_STREAMS.build(buildId),
			CD_EVENTS.BuildRecorded,
			toJson(
				BuildRecordSchema,
				create(BuildRecordSchema, { buildId, manifest: { bindle: app } }),
			),
		],
		[
			CD_STREAMS.promotion(promotionId),
			CD_EVENTS.EnvPromoteRequested,
			toJson(
				PromotionRecordSchema,
				create(PromotionRecordSchema, {
					promotionId,
					buildId,
					targetCampIds: ["yard/web"],
					state: PromotionState.QUEUED,
				}),
			),
		],
	] as const)
		await runtime.store.append(stream, [{ type, data }], {
			expectedSeq: 0,
			tenant,
			actor: { kind: "user", id: "seed" },
		});
	const sessions = new Map<string, CdReleaseSession>([
		["viewer", session({ kind: "user", id: "viewer" }, [app])],
		["reviewer", session({ kind: "user", id: "reviewer" }, [app])],
		["runner", session({ kind: "user", id: "runner" }, [app])],
		["other-owner", session({ kind: "user", id: "runner" }, ["acme/api"])],
		["agent", session({ kind: "agent", id: "sre" }, [app])],
		[
			"other-tenant",
			{ ...session({ kind: "user", id: "runner" }, [app]), tenant: "globex" },
		],
	]);
	const roles = new Map<string, ReleaseActionRole>([
		["sre", "proposal-agent"],
		["viewer", "reader"],
		["reviewer", "approver"],
		["runner", "executor"],
	]);
	const unused = async () => {
		throw new Error("A delivery action must not reach the release controller");
	};
	const { actions } = composeReleaseOperators(runtime, {
		cursorKey: createSecretKey(randomBytes(32)),
		authenticate: async ({ value }) =>
			sessions.get(value.replace(/^Bearer /u, "")),
		bind: () => ({
			role: async ({ id }) => roles.get(id),
			current: unused,
			authorize: unused,
			providerEvidence: unused,
			sources: { inspect: unused },
			releases: { adopt: unused },
			decisions: { review: unused },
			controller: { dispatch: unused },
		}),
	});
	if (!actions) throw new Error("Missing action mount");
	return {
		runtime,
		sessions,
		async post(who: string, body: DeliveryRequest, admitted = () => {}) {
			const { signal } = new AbortController();
			const caller = await actions.authenticate(
				{ kind: "bearer", value: `Bearer ${who}` },
				signal,
			);
			admitted();
			const response = await actions.endpoint.invoke(
				"delivery",
				new TextEncoder().encode(JSON.stringify(body)),
				{
					tenant,
					principal: caller?.principal ?? { kind: "user", id: "nobody" },
					now: actions.now,
					signal,
				},
			);
			if (!(response.body instanceof Uint8Array))
				throw new Error("Unexpected streaming response");
			return {
				status: response.status,
				body: JSON.parse(new TextDecoder().decode(response.body)),
			};
		},
	};
}

const reject = {
	verb: "reject",
	id: promotionId,
	reason: "error rate doubled",
};

it("keeps an agent's delivery request a proposal and answers a repeat with the same one", async () => {
	const { post, runtime } = await operatorMount();
	const first = await post("agent", reject);
	expect(first).toMatchObject({
		status: 202,
		body: { ok: true, status: "proposed", verb: "reject" },
	});
	expect(await post("agent", reject)).toEqual(first);
	expect(await runtime.host.cd.deliveryActions.proposals()).toHaveLength(1);
	expect(
		(await runtime.host.cd.promotions.get(promotionId as never))?.state,
	).toBe(PromotionState.QUEUED);
});

it("refuses callers without the app, another tenant and a session revoked after sign-in", async () => {
	const { post, runtime, sessions } = await operatorMount();
	expect(
		await post("reviewer", { verb: "delete", id: promotionId }),
	).toMatchObject({ status: 400 });
	const unknown = await post("reviewer", {
		...reject,
		id: "promo_ffffffffffffffffffffffff",
	});
	const outside = await post("other-owner", reject);
	expect(outside.status).toBe(unknown.status);
	expect(outside.body.reasons[0].code).toBe(unknown.body.reasons[0].code);
	expect((await post("other-tenant", reject)).status).toBe(401);
	expect(
		(await post("agent", reject, () => sessions.delete("agent"))).body,
	).toMatchObject({ ok: false });
	expect(await runtime.host.cd.deliveryActions.proposals()).toEqual([]);
});

it("lets each release role use only its own delivery verbs", async () => {
	const { post } = await operatorMount();
	const { id } = (await post("agent", reject)).body;
	const abort = { ...reject, verb: "abort" };
	for (const [who, action] of [
		["viewer", abort],
		["viewer", { verb: "approve", id }],
		["reviewer", abort],
		["runner", { verb: "approve", id }],
	] as const)
		expect((await post(who, action)).status).toBe(404);
	expect(
		await post("reviewer", { verb: "reject", id, reason: "noise" }),
	).toMatchObject({ status: 200, body: { status: "rejected" } });
	expect(await post("agent", reject)).toMatchObject({
		status: 409,
		body: { reasons: [{ code: "delivery-proposal-closed" }] },
	});
	expect((await post("runner", abort)).status).not.toBe(404);
});
