import { expect, it } from "vitest";
import {
	type CutoverAuthority,
	createReleaseCutover,
} from "../../src/compose/reviewed-delivery/cutover.js";
import {
	parseReleaseActionRequest,
	type ReleaseActionIntent,
} from "../../src/service/release-actions.js";
import { context, digestOf } from "../builds/fakes.js";
import { FAULT_SECRET } from "../faults.js";
import { createClock, createJournal } from "../journal.js";

const clock = createClock();
const ctx = context(clock.now);
const refused = async () => {
	throw new Error(`upstream refused ${FAULT_SECRET}`);
};
const planDigest = digestOf("plan");
const request = parseReleaseActionRequest({
	v: 1,
	verb: "execute",
	app: "shop",
	subjectId: digestOf("release"),
	expectedVersion: 2,
	idempotencyKey: "key",
	reason: "Release",
	params: { planDigest },
});
if (!request) throw new Error("Invalid request");
const command: ReleaseActionIntent = {
	operationId: digestOf("operation"),
	requestDigest: digestOf("request"),
	request,
	subject: {
		tenant: ctx.tenant,
		app: "shop",
		subjectId: digestOf("release"),
		version: 2,
		generation: 1,
		targetId: digestOf("target"),
		stepId: "api",
		operation: "deploy",
		planDigest,
		expiresAt: clock.now() + 1000,
		state: "ready",
	},
};
const admitted = (worker: CutoverAuthority["worker"], signal?: AbortSignal) =>
	createReleaseCutover(ctx.tenant, createJournal(clock, "reconcile"), {
		administrator: refused,
		snapshot: refused,
		changeAuthority: refused,
		worker,
	}).admitted(command, signal ? { ...ctx, signal } : ctx);

it("tells an unreadable or cancelled cutover check from one that answered no", async () => {
	expect(await admitted(async () => undefined)).toBe(false);
	await expect(admitted(refused)).rejects.toMatchObject({
		reason: "AUTHORITY_UNAVAILABLE",
		detail: expect.not.stringContaining("synthetic-credential"),
	});
	await expect(
		admitted(async () => undefined, AbortSignal.abort()),
	).rejects.toMatchObject({ reason: "CANCELLED" });
});
