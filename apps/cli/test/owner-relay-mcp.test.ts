import { expect, it, vi } from "vitest";
import { OwnerDeviceFailure } from "../src/owner-device-failure.js";
import { qualifyOwnerRelay } from "../src/owner-relay-mcp.js";
import { ownerTarget } from "./fixtures/owner-app.js";
import { readyRelay } from "./fixtures/owner-mcp.js";
import { relaySettings } from "./fixtures/owner-relay-settings.js";

function fixture() {
	const { origin } = ownerTarget;
	const settings = relaySettings(origin);
	const entries = new Map(Object.entries(settings));
	const controller = new AbortController();
	const read = vi.fn(async (name: string) => entries.get(name));
	const deposit = vi.fn(async () => {
		throw Error("Unexpected store mutation");
	});
	const request = vi.fn<import("../src/mcp-store-choice.js").ClientRequest>(
		async () => ({ action: "decline" }),
	);
	const report = vi.fn();
	const input = {
		origin,
		revision: "a".repeat(40),
		installationId: 10,
		accountId: settings.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
		signal: controller.signal,
		current: vi.fn(() => true),
		check: vi.fn(async () => {}),
		fetch: vi.fn(readyRelay),
		setup: { read, deposit },
	};
	return {
		input,
		entries,
		controller,
		request,
		report,
		run: () => qualifyOwnerRelay(input, request, report),
	};
}

it.each([
	["HOBO_CI_PUBLIC_URL", "https://another.example.test"],
	["HOBO_CI_BOOTSTRAP_ACCOUNT_ID", "unrelated"],
	["HOBO_CI_ACCOUNT_TOKEN", "different".repeat(7)],
	["HOBO_CI_CONTROL_TOKENS_JSON", "invalid-policy"],
] as const)("withholds MCP access when %s has changed", async (name, value) => {
	const { input, entries, request, run } = fixture();
	entries.set(name, value);
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_MCP_UNVERIFIED",
	});
	expect(input.fetch.mock.calls.map(([url]) => String(url))).toEqual([
		`${input.origin}/healthz`,
		`${input.origin}/readyz`,
	]);
	expect(JSON.stringify(request.mock.calls)).not.toContain(value);
	expect(input.setup.deposit).not.toHaveBeenCalled();
});

it("requires the verified GitHub installation to belong to the account", async () => {
	const { input, run } = fixture();
	input.installationId = 11;
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_MCP_UNVERIFIED",
	});
	expect(input.fetch).toHaveBeenCalledTimes(2);
	expect(
		input.fetch.mock.calls.some(([url]) => String(url).endsWith("/mcp")),
	).toBe(false);
});

it("rejects a redirect before reading the owner store", async () => {
	const { input, run } = fixture();
	input.fetch.mockResolvedValueOnce(
		Response.redirect("https://another.example.test"),
	);
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_MCP_UNVERIFIED",
	});
	expect(input.fetch).toHaveBeenCalledExactlyOnceWith(
		`${input.origin}/healthz`,
		expect.objectContaining({ redirect: "error", headers: {} }),
	);
	expect(input.setup.read).not.toHaveBeenCalled();
});

it("withholds account access until the production reader is ready", async () => {
	const { input, request, run } = fixture();
	input.fetch.mockImplementation(async (url, init) => {
		if (String(url).endsWith("/readyz")) return Response.json({ ready: false });
		return readyRelay(url, init);
	});
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_MCP_UNVERIFIED",
	});
	expect(input.setup.read).not.toHaveBeenCalled();
	expect(input.fetch.mock.calls.map(([url]) => String(url))).toEqual([
		`${input.origin}/healthz`,
		`${input.origin}/readyz`,
	]);
	expect(request).toHaveBeenCalledOnce();
});

it.each(["/readyz", "/mcp"])(
	"does not certify an alias that moved during %s",
	async (path) => {
		const { input, run, report } = fixture();
		let moved = false;
		input.fetch.mockImplementation(async (url, options) => {
			if (String(url).endsWith(path)) moved = true;
			if (moved && String(url).endsWith("/healthz"))
				return Response.json({ commit: "b".repeat(40) });
			return readyRelay(url, options);
		});
		await expect(run()).rejects.toMatchObject({
			code: "HOBO_OWNER_MCP_UNVERIFIED",
		});
		expect(
			input.fetch.mock.calls.filter(([url]) =>
				String(url).endsWith("/healthz"),
			),
		).toHaveLength(path === "/readyz" ? 2 : 3);
		expect(
			input.fetch.mock.calls.some(([, init]) =>
				new Headers(init?.headers).has("authorization"),
			),
		).toBe(path === "/mcp");
		expect(report.mock.calls).toEqual([
			["verifying"],
			["paused", "HOBO_OWNER_MCP_UNVERIFIED"],
		]);
	},
);

it("stops when the session changes during MCP initialization", async () => {
	const { input, run, request } = fixture();
	input.fetch.mockImplementation(async (url, options) => {
		if (String(url).endsWith("/mcp")) input.current.mockReturnValue(false);
		return readyRelay(url, options);
	});
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_SESSION_CHANGED",
	});
	expect(input.fetch).toHaveBeenCalledTimes(4);
	expect(request).not.toHaveBeenCalled();
});

it("keeps the pending operation intact and does not retry the store on a lost receipt", async () => {
	const { input, request, run } = fixture();
	input.setup.read.mockRejectedValueOnce(
		new OwnerDeviceFailure("HOBO_OWNER_STORE_RECEIPT_MISSING"),
	);
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_STORE_RECEIPT_MISSING",
	});
	expect(input.setup.read).toHaveBeenCalledOnce();
	expect(input.setup.deposit).not.toHaveBeenCalled();
	expect(request).not.toHaveBeenCalled();
});

it("checks cancellation after a recovery response before using the saved session", async () => {
	const { input, controller, request, run, report } = fixture();
	input.fetch.mockRejectedValueOnce(Error("private diagnostic"));
	request.mockImplementationOnce(async () => {
		controller.abort();
		return { action: "accept", content: {} };
	});
	await expect(run()).rejects.toMatchObject({ code: "HOBO_OWNER_CANCELLED" });
	expect(JSON.stringify([request.mock.calls, report.mock.calls])).not.toContain(
		"private diagnostic",
	);
	expect(input.fetch).toHaveBeenCalledOnce();
	expect(input.setup.read).not.toHaveBeenCalled();
});

it("never sends a bearer with write privileges to the monitoring endpoint", async () => {
	const { input, entries, request, run } = fixture();
	const key = "HOBO_CI_CONTROL_TOKENS_JSON";
	entries.set(
		key,
		relaySettings(input.origin)[key].replace(
			'"policy:read"',
			'"policy:read","operations:write"',
		),
	);
	await expect(run()).rejects.toMatchObject({
		code: "HOBO_OWNER_MCP_UNVERIFIED",
	});
	expect(input.fetch).toHaveBeenCalledTimes(2);
	expect(
		input.fetch.mock.calls.every(
			([, init]) => !new Headers(init?.headers).has("authorization"),
		),
	).toBe(true);
	expect(request).toHaveBeenCalledWith(
		"elicitation/create",
		expect.objectContaining({
			message: expect.stringContaining("only policy:read"),
		}),
	);
});
it("rechecks the checkout in the same session before reading the credential", async () => {
	const { input, request, run, report } = fixture();
	input.check.mockRejectedValueOnce(
		new OwnerDeviceFailure("HOBO_OWNER_CHECKOUT_CHANGED"),
	);
	request.mockImplementationOnce(async () => {
		expect(input.setup.read).not.toHaveBeenCalled();
		expect(input.fetch).not.toHaveBeenCalled();
		return { action: "accept", content: {} };
	});
	await run();
	expect(input.check).toHaveBeenCalledTimes(3);
	expect(report).toHaveBeenLastCalledWith(
		"completed",
		"HOBO_CI_MCP_READY_STATELESS",
	);
});
