import { afterEach, expect, it, vi } from "vitest";
import { firstBookingCount } from "./booking-start.js";
import { bootAssets } from "./kernel.js";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("begins compilation before the payload arrives and keeps asset order", async () => {
	const fetchKernel = vi.fn(
		async () =>
			new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), {
				headers: { "Content-Type": "application/wasm" },
			}),
	);
	vi.stubGlobal("fetch", fetchKernel);
	const payload = Promise.withResolvers<string>();
	const pending = bootAssets(payload.promise, Promise.resolve(42));
	expect(fetchKernel).toHaveBeenCalledOnce();
	payload.resolve("guest");
	const [kernel, ...assets] = await pending;
	expect(kernel).toBeInstanceOf(WebAssembly.Module);
	expect(assets).toEqual(["guest", 42]);
	await expect(bootAssets(Promise.reject(Error("bad digest")))).rejects.toThrow(
		"bad digest",
	);
});

it("rejects an unavailable kernel", async () => {
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
	await expect(bootAssets(Promise.resolve(42))).rejects.toThrow();
});

it("uses the first successful count, including zero, without another delay", async () => {
	vi.useFakeTimers();
	const read = vi
		.fn()
		.mockRejectedValueOnce(Error("starting"))
		.mockResolvedValue(0);
	const pending = firstBookingCount(read, () => false);
	expect(read).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(25);
	await expect(pending).resolves.toBe(0);
	expect(read).toHaveBeenCalledTimes(2);
});
