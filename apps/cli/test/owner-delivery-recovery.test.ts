import { expect, it, vi } from "vitest";
import {
	deliveryPause,
	recoveryPrompt,
} from "../src/owner-delivery-recovery.js";
import { deliverPaired } from "../src/owner-device-delivery.js";

const credential = "HOBO_CI_DEPLOY_AUTH_REQUIRED";
const refused = {
	ok: false,
	tool: "ci",
	status: "error",
	code: credential,
	output: null,
};

it.each([
	["HOBO_CI_RELAY_PROJECTION_REQUIRED", "host"],
	["HOBO_CI_SECRET_STORE_NOT_CONNECTED", "host"],
	["HOBO_CI_SECRET_STORE_BINDING_INVALID", "host"],
	["HOBO_CI_RELAY_CONFIG_INCOMPLETE", "settings"],
	["HOBO_CI_RELAY_CONFIG_UNVERIFIED", "store"],
	["HOBO_CI_SECRET_STORE_SESSION_REQUIRED", "store"],
	["HOBO_CI_RELAY_PLACEMENT_INVALID", "placement"],
	["HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET", "placement"],
	["HOBO_CI_DEPLOY_YARD_UNREADABLE", "checkout"],
	[credential, "vercel"],
])("routes %s to its correction only before dispatch", (code, repair) => {
	const pause = deliveryPause(code);
	expect(pause).toMatchObject({ kind: "repair", repair });
	for (const target of ["preview", "production"] as const) {
		const prompt = recoveryPrompt(target, pause);
		expect(prompt.recovery.submit).toBe(`Retry ${target}`);
		expect(prompt.recovery.links.map((link) => link.href)).toEqual(
			repair === "vercel" ? ["https://vercel.com/account/tokens"] : [],
		);
	}
	for (const data of [
		{ delivery: null },
		{ failedDeployment: "dpl_x" },
		{ rollback: "pending" },
		null,
	]) {
		expect(deliveryPause(code, data).kind).toBe("reconcile");
	}
});

it.each([
	"HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED",
	"HOBO_CI_DEPLOY_VERCEL_REFUSED",
	"HOBO_CI_DEPLOY_ROLLED_BACK",
	"HOBO_CI_DEPLOY_ROLLBACK_FAILED",
	"HOBO_CI_DEPLOY_ROLLBACK_TARGET_UNKNOWN",
	"HOBO_CI_RELAY_GRANT_UNCONFIRMED",
	"HOBO_CI_RELAY_STAGE_UNCONFIRMED",
	"HOBO_UNKNOWN_PRIVATE_DETAIL",
])("refuses replay for %s even after acceptance", async (code) => {
	const send = vi.fn(async () => ({ ...refused, code }));
	const request = vi.fn(async () => ({ action: "accept", content: {} }));
	await expect(
		deliverPaired(
			request,
			new AbortController().signal,
			vi.fn(),
			async () => {},
			() => true,
			send,
		),
	).rejects.toMatchObject({ code: "HOBO_OWNER_DELIVERY_UNCERTAIN" });
	expect(request).toHaveBeenCalledWith(
		"elicitation/create",
		expect.objectContaining({ retry: false }),
	);
	expect(JSON.stringify(request.mock.calls)).not.toContain("PRIVATE_DETAIL");
	expect(send).toHaveBeenCalledOnce();
});

it.each(["checking", "running", "dispatching", "paused", "confirming"])(
	"cancels during %s without another dispatch",
	async (phase) => {
		const control = new AbortController();
		const at = (name: string) => {
			if (name === phase) control.abort();
		};
		const send = vi.fn(async () => {
			at("dispatching");
			return refused;
		});
		await expect(
			deliverPaired(
				async () => {
					at("confirming");
					return { action: "accept", content: {} };
				},
				control.signal,
				at,
				async () => at("checking"),
				() => true,
				send,
			),
		).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
		expect(send).toHaveBeenCalledTimes(
			["checking", "running"].includes(phase) ? 0 : 1,
		);
	},
);
