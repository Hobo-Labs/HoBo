import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	retryDelaysMs,
	retryDownload,
} from "../../../../../scripts/retry-download.mts";

const wait = vi.fn(async (_ms: number) => {});

beforeEach(() => {
	wait.mockClear();
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

it("returns a first success without waiting", async () => {
	expect(await retryDownload("Nod", () => "source", wait)).toBe("source");
	expect(wait).not.toHaveBeenCalled();
});

it("recovers when a download is refused and then works", async () => {
	const download = vi
		.fn<() => string>()
		.mockImplementationOnce(() => {
			throw new Error("returned error: 403");
		})
		.mockReturnValue("source");
	expect(await retryDownload("Nod", download, wait)).toBe("source");
	expect(download).toHaveBeenCalledTimes(2);
	expect(wait.mock.calls).toEqual([[retryDelaysMs[0]]]);
	expect(console.warn).toHaveBeenCalledWith(
		expect.stringContaining("returned error: 403"),
	);
});

it("fails with the last error when every attempt fails", async () => {
	const download = vi.fn(async () => {
		throw new Error(`attempt ${download.mock.calls.length}`);
	});
	await expect(retryDownload("Nod", download, wait)).rejects.toThrow(
		`attempt ${retryDelaysMs.length + 1}`,
	);
	expect(wait.mock.calls).toEqual(retryDelaysMs.map((ms) => [ms]));
});
