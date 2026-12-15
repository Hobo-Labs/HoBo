import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	createReleaseMonitor,
	promotionSpanId,
	promotionTraceId,
	RELEASE_RESOURCE as R,
} from "../../src/telemetry/index.js";

const release = {
	version: "1.0",
	revision: "old",
	digest: `sha256:${"a".repeat(64)}`,
	commit: "b".repeat(40),
	ciRun: "42",
	promotionId: "pilot",
};
const service = {
	tenant: "one",
	project: "billing",
	service: "checkout",
	environment: "production",
	layer: "application",
	metric: "errors",
} as const;
const deployment = {
	stationId: "station",
	yardId: "yard",
	campId: "camp",
	provider: "aws",
	region: "us-west-1",
	baseline: release,
	candidate: {
		...release,
		revision: "new",
		version: "2.0",
		promotionId: "promotion",
	},
};
const point = { value: 0, unit: "1", traffic: 2, attributes: {}, atMs: 60000 };
const ctx = { tenant: "one", now: () => point.atMs };
function exporter(http: HttpTransport) {
	return { endpoint: "https://collector.example", http };
}

describe("release monitor", () => {
	it("requires complete matching evidence and links only the trusted deployment to promotion spans", async () => {
		const monitor = createReleaseMonitor({ ...service, deployment });
		for (let i = 1; i <= 5; i++) {
			const atMs = i * 60000;
			const clock = { ...ctx, now: () => atMs };
			expect(await monitor.baseline({ ...point, atMs }, clock)).toBe(
				"disabled",
			);
			expect(monitor.compare(clock).status).toBe("insufficient");
			await monitor.candidate({ ...point, atMs, value: 0.3 }, clock);
		}
		const complete = { ...ctx, now: () => 300000 };
		const result = monitor.compare(complete);
		expect(result.status).toBe("observed");
		if (result.status !== "observed") return;
		expect(result.pairs).toHaveLength(5);
		expect(result.pairs[4]).toEqual({
			atMs: 300000,
			baseline: 0,
			candidate: 0.3,
		});
		expect(result.candidate).toMatchObject({
			[R.trace]: promotionTraceId("promotion"),
			[R.span]: promotionSpanId("promotion", "camp"),
			[R.revision]: "new",
			[R.region]: "us-west-1",
			[R.ciRun]: "42",
		});
		expect(result.baseline[R.revision]).toBe("old");
		expect(monitor.compare({ ...complete, tenant: "two" }).status).toBe(
			"denied",
		);
		expect(monitor.compare({ ...ctx, now: () => 360000 }).status).toBe(
			"insufficient",
		);
	});
	it("rejects unbound, skewed, incompatible, repeated and unscoped observations before export", async () => {
		const monitor = createReleaseMonitor({ ...service, deployment });
		expect(await monitor.baseline(point, { ...ctx, tenant: "two" })).toBe(
			"denied",
		);
		expect(
			await monitor.baseline(
				{ ...point, attributes: { [R.region]: "other" } },
				ctx,
			),
		).toBe("unknown");
		expect(await monitor.baseline({ ...point, traffic: 0 }, ctx)).toBe(
			"no-traffic",
		);
		expect(await monitor.baseline({ ...point, unit: "ms" }, ctx)).toBe(
			"invalid",
		);
		expect(await monitor.baseline(point, { ...ctx, now: () => 90001 })).toBe(
			"stale",
		);
		expect(await monitor.baseline(point, ctx)).toBe("disabled");
		expect(await monitor.baseline(point, ctx)).toBe("duplicate");
		const malformed = createReleaseMonitor({
			...service,
			deployment: {
				...deployment,
				baseline: { ...release, digest: "missing" },
			},
		});
		expect(await malformed.baseline(point, ctx)).toBe("unknown");
		expect(malformed.compare(ctx).status).toBe("unknown");
	});
	it("separates layers on the collector resource without copying identifiers into measurement labels", async () => {
		const payloads: string[] = [];
		const otlp = exporter(async (request) => {
			payloads.push(String(request.body));
			return { status: 200, headers: {}, body: "{}" };
		});
		for (const signal of [
			{ layer: "application", metric: "errors" },
			{ layer: "infrastructure", metric: "health" },
			{ layer: "control", metric: "deployment" },
		] as const) {
			const monitor = createReleaseMonitor({
				...service,
				...signal,
				deployment,
				exporter: otlp,
			});
			expect(await monitor.candidate(point, ctx)).toBe("exported");
			const payload = JSON.parse(payloads.pop() ?? "{}").resourceMetrics[0];
			expect(payload.resource.attributes).toEqual(
				expect.arrayContaining([
					{ key: R.layer, value: { stringValue: signal.layer } },
					{ key: R.revision, value: { stringValue: "new" } },
				]),
			);
			expect(
				payload.scopeMetrics[0].metrics[0].gauge.dataPoints[0].attributes,
			).toEqual([]);
		}
		const basic = createReleaseMonitor({ ...service, exporter: otlp });
		expect(await basic.candidate(point, ctx)).toBe("exported");
		expect(payloads[0]).not.toContain(R.revision);
		expect(basic.compare(ctx).status).toBe("unknown");
	});
	it.each([
		[403, "{}", "refused"],
		[429, "{}", "unavailable"],
		[200, '{"partialSuccess":{"rejectedDataPoints":"1"}}', "partial"],
	] as const)(
		"reports exporter degradation for %s without throwing",
		async (status, body, condition) => {
			const monitor = createReleaseMonitor({
				...service,
				deployment,
				exporter: exporter(async () => ({ status, headers: {}, body })),
			});
			expect(await monitor.candidate(point, ctx)).toBe(condition);
		},
	);
	it("caps concurrent exports and redacts transport exceptions", async () => {
		const monitor = createReleaseMonitor({
			...service,
			deployment,
			exporter: exporter(async () => {
				throw new Error("private");
			}),
		});
		const first = monitor.candidate(point, ctx);
		expect(
			await monitor.candidate(
				{ ...point, atMs: 120000 },
				{ ...ctx, now: () => 120000 },
			),
		).toBe("busy");
		expect(await first).toBe("unavailable");
	});
});
