import { describe, expect, it, vi } from "vitest";
import { runRepairs } from "../src/worker.js";

describe("repair scanners", () => {
	it("records each completed repair cycle independently across wakeups", async () => {
		const marks: [number, boolean, string][] = [];
		let clock = 0;
		const evidence = {
			start: async () => String(++clock),
			finish: async (index: number, ok: boolean, at: string) => {
				marks.push([index, ok, at]);
			},
		};
		await runRepairs(
			[
				async () => ({ more: false, truncated: false }),
				async () => ({ more: true, truncated: false, skipped: true }),
			],
			evidence,
		);
		expect(marks).toEqual([[0, true, "1"]]);
		await runRepairs(
			[
				async () => ({ more: true, truncated: false }),
				async () => ({ more: false, truncated: false }),
			],
			evidence,
		);
		expect(marks).toEqual([
			[0, true, "1"],
			[1, true, "4"],
		]);
		await runRepairs(
			[
				async () => ({ more: true, truncated: true }),
				async () => ({ more: false, truncated: false, failed: true }),
			],
			evidence,
		);
		expect(marks.slice(2)).toEqual([
			[0, false, "5"],
			[1, false, "6"],
		]);
	});
	it("continues repair and preserves failures when the logging sink throws", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {
			throw new Error("logging unavailable");
		});
		try {
			const later = vi.fn(async () => ({ more: false, truncated: false }));
			const result = await runRepairs([
				async () => {
					throw new Error("scanner failed");
				},
				later,
			]);
			expect(later).toHaveBeenCalledOnce();
			expect(result.failed).toBe(true);
		} finally {
			log.mockRestore();
		}
	});
	it("reports fixed stages and safe statuses without logging exception details", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await runRepairs([
				async () => {
					throw new Error("GitHub deliveries lookup failed (403)");
				},
				async () => ({ more: false, truncated: false, failed: true }),
			]);
			const messages = log.mock.calls.map(([message]) => String(message));
			expect(messages).toEqual([
				JSON.stringify({
					event: "hobo_ci_worker_failure",
					stage: "repair-scanner",
					scanner: 0,
					status: 403,
				}),
				JSON.stringify({
					event: "hobo_ci_worker_failure",
					stage: "repair-scanner",
					scanner: 1,
				}),
			]);
			expect(messages.join(" ")).not.toContain("secret");
		} finally {
			log.mockRestore();
		}
	});
	it("runs repair scanners sequentially and continues after one scanner fails", async () => {
		const order: string[] = [];
		const result = await runRepairs([
			async () => {
				order.push("first");
				throw new Error("private");
			},
			async () => {
				order.push("second");
				return { more: true, truncated: false };
			},
		]);
		expect(order).toEqual(["first", "second"]);
		expect(result).toEqual({ failed: true, more: true, truncated: false });
	});
});
