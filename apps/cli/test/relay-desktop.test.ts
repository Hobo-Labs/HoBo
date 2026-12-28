import { once } from "node:events";
import { createServer } from "node:net";
import { basename } from "node:path";
import { expect, it, vi } from "vitest";
import { withOwnerDevice } from "../src/owner-device-host.js";
import {
	OwnerDeviceFailure,
	type runOwnerDevice,
} from "../src/owner-device-session.js";
import { runRelayDesktop } from "../src/relay-desktop.js";

function fixture(args: string[] = []) {
	const desktop = {
		args,
		interactive: true,
		signal: new AbortController().signal,
		emit: vi.fn<(message: string) => void>(),
		open: vi.fn<(url: string) => void>(),
	};
	const revision = "a".repeat(40);
	const main = vi.fn(async () => revision);
	const run = vi.fn<typeof runOwnerDevice>();
	const start = () => runRelayDesktop(desktop, run, main);
	return { desktop, revision, main, run, start };
}

it("delivers the invitation exclusively to the local browser", async () => {
	const { desktop, revision, run, start } = fixture();
	run.mockImplementation(async (options) => {
		expect(basename(options.cwd)).toBe("relay");
		expect(options.revision).toBe(revision);
		expect(options.origin).toBe(`http://127.0.0.1:${options.port}`);
		expect(options.signal).toBe(desktop.signal);
		expect(options.localDesktop).toBe(true);
		expect(options.privatePreview).toBe(true);
		expect(options.chatgptPreview).toBeUndefined();
		expect(options.storePolicy).toBeUndefined();
		const invitation = `${options.origin}/start/fixture-private`;
		options.invite?.(invitation);
		expect(desktop.open).toHaveBeenCalledExactlyOnceWith(invitation);
		options.announce({
			verificationUri: "fixture-private",
			userCode: "fixture-code",
			expiresAt: Date.now() + 1000,
		});
		options.report?.("connected", "fixture-detail");
		return ["preview", "production"].map(() => ({
			ok: true,
			code: "HOBO_CI_DEPLOYED",
		}));
	});
	expect(await start()).toBe(0);
	const log = desktop.emit.mock.calls.flat().join(" ");
	expect(log).toContain(revision);
	expect(log).not.toMatch(/fixture|127\.0\.0\.1/);
	expect(run).toHaveBeenCalledTimes(1);
});

it("reserves a loopback listener before issuing the private invitation", async () => {
	const { desktop, run, start } = fixture();
	desktop.open.mockImplementation(() => {
		throw new Error("fixture");
	});
	run.mockImplementation(async (options) => {
		const busy = createServer().listen(options.port, "127.0.0.1");
		await once(busy, "listening");
		try {
			return await withOwnerDevice(
				{ ...options, scope: "test" },
				async () => [],
			);
		} finally {
			busy.close();
		}
	});
	expect(await start()).toBe(1);
	expect(desktop.open).toHaveBeenCalledOnce();
	const invitation = new URL(desktop.open.mock.calls[0]?.[0] ?? "");
	expect(invitation.hostname).toBe("127.0.0.1");
	expect(Number(invitation.port)).toBeGreaterThanOrEqual(1024);
	const output = desktop.emit.mock.calls.flat().join(" ");
	expect(output).toContain("HOBO_OWNER_BROWSER_UNAVAILABLE");
	expect(output).not.toContain(invitation.href);
});

it("reports a browser launch error without printing the invitation", async () => {
	const { desktop, run, start } = fixture();
	desktop.open.mockImplementation((url) => {
		throw new Error(url);
	});
	run.mockImplementation((options) =>
		withOwnerDevice({ ...options, scope: "test" }, async () => []),
	);
	expect(await start()).toBe(1);
	const output = desktop.emit.mock.calls.flat().join(" ");
	expect(output).toContain("HOBO_OWNER_BROWSER_UNAVAILABLE");
	expect(output).not.toContain("127.0.0.1");
});

it.each([false, true])(
	"expires only unopened desktop invitations (loaded: %s)",
	async (loaded) => {
		const { desktop, run, start } = fixture();
		const opened = new Promise<string>((resolve) => {
			desktop.open.mockImplementation(resolve);
		});
		const stop = new AbortController();
		desktop.signal = stop.signal;
		const deliver = vi.fn(async () => []);
		run.mockImplementation((options) =>
			withOwnerDevice({ ...options, scope: "test" }, deliver),
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const task = start();
		try {
			const url = await Promise.race([opened, task.then(() => "")]);
			expect(url).toBeTruthy();
			if (loaded) {
				const page = await fetch(url);
				expect(page.status).toBe(200);
				await page.text();
			}
			await vi.advanceTimersByTimeAsync(60_000);
			if (loaded) {
				const page = await fetch(url);
				expect(page.status).toBe(200);
				await page.text();
				stop.abort();
				expect(desktop.emit.mock.calls.flat().join(" ")).not.toContain(
					"HOBO_OWNER_BROWSER_UNAVAILABLE",
				);
			} else {
				expect(desktop.emit.mock.calls.flat().join(" ")).toContain(
					"HOBO_OWNER_BROWSER_UNAVAILABLE",
				);
			}
			expect(await task).toBe(1);
			expect(desktop.emit.mock.calls.flat().join(" ")).not.toContain(url);
			expect(deliver).not.toHaveBeenCalled();
		} finally {
			stop.abort();
			vi.useRealTimers();
			await task;
		}
	},
);

it("respects reuse-only before opening the browser", async () => {
	const { desktop, run, start } = fixture(["--reuse-only"]);
	run.mockRejectedValue(new OwnerDeviceFailure("HOBO_OWNER_REUSE_UNAVAILABLE"));
	expect(await start()).toBe(1);
	expect(run.mock.calls[0]?.[0].storePolicy).toBe("reuse-only");
	expect(desktop.open).not.toHaveBeenCalled();
	expect(desktop.emit).toHaveBeenCalledWith(
		expect.stringContaining("HOBO_OWNER_REUSE_UNAVAILABLE"),
	);
});

it.each([
	{ interactive: false, args: [] },
	{ interactive: true, args: ["--remember"] },
	{ interactive: true, args: ["--reuse-only", "--origin", "other"] },
])(
	"refuses $args when interactive=$interactive",
	async ({ interactive, args }) => {
		const { desktop, run, start, main } = fixture(args);
		desktop.interactive = interactive;
		expect(await start()).toBe(1);
		expect(main).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
		expect(desktop.open).not.toHaveBeenCalled();
	},
);

it("stops before pairing when main cannot be verified", async () => {
	const { desktop, run, start, main } = fixture();
	main.mockRejectedValue(new Error("private checkout details"));
	expect(await start()).toBe(1);
	expect(run).not.toHaveBeenCalled();
	expect(desktop.emit.mock.calls.flat().join(" ")).not.toContain("private");
});

it("requires both deployment receipts before reporting success", async () => {
	const { desktop, run, start } = fixture();
	run.mockResolvedValue([{ ok: true, code: "HOBO_CI_DEPLOYED" }]);
	expect(await start()).toBe(1);
	expect(run).toHaveBeenCalledTimes(1);
	expect(desktop.emit).toHaveBeenCalledWith(
		expect.stringContaining("HOBO_OWNER_DELIVERY_UNCERTAIN"),
	);
});

it("keeps an interrupted dispatch unresolved without retrying", async () => {
	const { desktop, run, start } = fixture();
	run.mockRejectedValue(
		new OwnerDeviceFailure("HOBO_OWNER_DELIVERY_UNCERTAIN"),
	);
	expect(await start()).toBe(1);
	expect(run).toHaveBeenCalledTimes(1);
	expect(desktop.emit).toHaveBeenCalledWith(
		expect.stringContaining("HOBO_OWNER_DELIVERY_UNCERTAIN"),
	);
});
