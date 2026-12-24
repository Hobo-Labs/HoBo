import type { JsonObject } from "@hobo/core/json";
import { expect, it, type TestContext } from "vitest";
import { openApplicationWorld } from "./support/application-world.js";

async function fixture({ onTestFinished }: TestContext) {
	const world = await openApplicationWorld();
	onTestFinished(world.close);
	const send = async (path: string, body: JsonObject) => {
		const response = await fetch(new URL(path, world.url), {
			method: "POST",
			headers: { "content-type": "application/json", accept: "text/html" },
			body: JSON.stringify(body),
		});
		return { response, text: await response.text() };
	};
	const report = async (body: JsonObject) => {
		const { response, text } = await send("/v1/operations/report", body);
		return { code: response.status, body: JSON.parse(text) };
	};
	const offered = async () =>
		(await send("/v1/operations", { intent: "status" })).response.headers.get(
			"x-hobo-support-report",
		);
	const status = async () =>
		(await send("/v1/operations", { intent: "status" })).text.replaceAll(
			"&quot;",
			'"',
		);
	return { world, report, offered, status };
}
const denied = {
	code: 403,
	body: { status: "denied", reason: "resource_access" },
};
const unavailable = {
	code: 503,
	body: { status: "unavailable", reason: "refresh_before_retry" },
};
const missing = { code: 404, body: { status: "refused", reason: "report" } };

it("refuses a second owner and a viewer the report the owner can read and erase", async (ctx) => {
	const { offered, report, world } = await fixture(ctx);
	const preview = await report({ intent: "preview" });
	expect(preview).toMatchObject({ code: 200, body: { status: "reported" } });
	const { reportId } = preview.body.report;
	const invitation = {
		recipient: { kind: "user", id: "viewer" },
		role: "viewer",
		purpose: "status",
		actions: ["read"],
		expiresAtMs: Date.now() + 60_000,
	} as const;
	const owner = world.session("owner");
	const offer = await owner({ intent: "preview", invitation });
	if (offer.status !== "previewed") throw new Error(offer.status);
	const { grantId } = offer;
	await owner({ intent: "invite", invitation, grantId });
	expect(
		await world.session("viewer")({ intent: "accept", grantId }),
	).toMatchObject({ status: "accepted" });
	expect(await world.session("viewer")({ intent: "status" })).toMatchObject({
		status: "observed",
	});
	for (const user of ["second", "viewer"]) {
		world.state.user = user;
		expect(await offered()).toBe(user === "viewer" ? "denied" : null);
		for (const body of [
			{ intent: "preview" },
			{ intent: "read", reportId },
			{ intent: "cancel", reportId },
		])
			expect(await report(body)).toEqual(denied);
	}
	world.state.user = "owner";
	expect(await offered()).toBe("available");
	expect(await report({ intent: "read", reportId })).toEqual(preview);
	expect(await report({ intent: "cancel", reportId })).toEqual({
		code: 200,
		body: { status: "erased" },
	});
	expect(await report({ intent: "read", reportId })).toEqual(missing);
	expect(await report({ intent: "cancel", reportId })).toEqual(missing);
	expect(world.executed).toEqual([]);
});

it("withholds a report when access ends while it is prepared", async (ctx) => {
	const { report, world } = await fixture(ctx);
	world.state.onObserve = () => {
		world.state.user = "second";
	};
	expect(await report({ intent: "preview" })).toEqual(denied);
});

it("keeps a report whose access could not be checked and says so", async (ctx) => {
	const { report, world } = await fixture(ctx);
	const preview = await report({ intent: "preview" });
	const { reportId } = preview.body.report;
	for (const intent of ["read", "cancel"]) {
		let resolved = 0;
		world.state.onResolve = () => {
			if (++resolved === 2) throw new Error("private session details");
		};
		expect(await report({ intent, reportId })).toEqual(unavailable);
	}
	world.state.onResolve = () => {};
	expect(await report({ intent: "read", reportId })).toEqual(preview);
});

it("shows the status without offering a report while ownership cannot be checked", async (ctx) => {
	const { offered, report, status, world } = await fixture(ctx);
	world.state.unaudited = true;
	expect(await status()).toContain('"state":"running"');
	expect(await offered()).toBeNull();
	expect(await report({ intent: "preview" })).toEqual(unavailable);
	world.state.unaudited = false;
	expect(await offered()).toBe("available");
});

it("refuses a report without its alert history and still shows the status", async (ctx) => {
	const { report, status, world } = await fixture(ctx);
	world.state.stalled = true;
	expect(await report({ intent: "preview" })).toEqual(unavailable);
	const page = await status();
	expect(page).toContain('"state":"running"');
	expect(page).toContain('"alerts":null');
	world.state.stalled = false;
	world.state.history = undefined;
	expect(await report({ intent: "preview" })).toEqual(unavailable);
}, 15_000);

it("reads and erases a held report while the host is unreachable", async (ctx) => {
	const { report, world } = await fixture(ctx);
	const preview = await report({ intent: "preview" });
	const { reportId } = preview.body.report;
	world.state.lost = true;
	expect(await report({ intent: "read", reportId })).toEqual(preview);
	expect(await report({ intent: "cancel", reportId })).toMatchObject({
		body: { status: "erased" },
	});
	expect(await report({ intent: "read", reportId })).toEqual(missing);
});

it("refuses to report a revision that is not the deployed one", async (ctx) => {
	const { report, world } = await fixture(ctx);
	world.state.application = { revision: "r2" };
	expect(await report({ intent: "preview" })).toEqual({
		code: 409,
		body: { status: "refused", reason: "stale" },
	});
});

it("refuses unreadable commands and hides why a report could not be prepared", async (ctx) => {
	const { report, world } = await fixture(ctx);
	for (const body of [
		{},
		{ intent: "send" },
		{ intent: "preview", recipient: "support@example.org" },
		{ intent: "read" },
		{ intent: "read", reportId: "../other" },
	])
		expect((await report(body)).code).toBe(400);
	world.state.lost = true;
	expect(await report({ intent: "preview" })).toEqual(unavailable);
});
