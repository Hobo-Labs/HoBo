import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	createReleaseInvestigation,
	createReleaseMonitor,
	createReleaseWatch,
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
			baselineTraffic: 2,
			candidateTraffic: 2,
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

it("joins bounded trace and log metadata without copying payloads or accepting a foreign cursor scope", () => {
	const investigation = createReleaseInvestigation(
		{ ...service, deployment },
		"sre",
		"orders",
	);
	const traceId = "a".repeat(32);
	const spanId = "b".repeat(16);
	const parent = {
		traceId,
		spanId,
		startMs: 1000,
		endMs: 60000,
		status: "ok",
		attributes: { password: "synthetic-private" },
	} as const;
	const child = {
		...parent,
		parentSpanId: spanId,
		spanId: "c".repeat(16),
		startMs: 2000,
	};
	const log = {
		traceId,
		spanId: child.spanId,
		endMs: 60000,
		severity: "error",
		body: "synthetic-private",
	} as const;
	investigation.application(parent, ctx);
	investigation.dependency(child, ctx);
	investigation.dependency(log, ctx);
	const reader = { ...ctx, subject: "sre" };
	const query = { traceId, after: 0, fromMs: 0, toMs: 60000 };
	const page = investigation.search(query, reader);
	expect(page.status).toBe("sampled");
	if (page.status !== "sampled") return;
	expect(page.rows).toMatchObject([
		{ service: "checkout", durationMs: 59000 },
		{ service: "orders", parent: spanId },
		{ severity: "error" },
	]);
	expect(JSON.stringify(page)).not.toContain("synthetic-private");
	expect(
		investigation.search({ ...query, after: 1 }, { ...reader, tenant: "other" })
			.status,
	).toBe("denied");
	expect(
		investigation.search(query, { ...reader, signal: AbortSignal.abort() })
			.status,
	).toBe("denied");
	expect(investigation.search({ ...query, toMs: 400000 }, reader).status).toBe(
		"invalid",
	);
	for (let i = 0; i < 18; i++) investigation.dependency(log, ctx);
	expect(investigation.search(query, reader)).toMatchObject({
		more: true,
		rows: expect.any(Array),
	});
	expect(investigation.application(parent, { ...ctx, now: () => 120000 })).toBe(
		"skew",
	);
	expect(
		investigation.search(
			{ fromMs: 900000, toMs: 960000, after: 0 },
			{ ...reader, now: () => 960000 },
		),
	).toMatchObject({ truncated: true, status: "unknown" });
	investigation.clear();
	expect(investigation.search(query, reader).status).toBe("unknown");
});

it("delivers sustained breach, recovery and missing alerts independently of reasoning with scoped MCP pages", async () => {
	const alerts: string[] = [];
	const watch = createReleaseWatch(
		{ ...service, deployment },
		{
			limit: 0.05,
			severity: "ticket",
			subject: "sre",
			cwd: "/work",
			maintenance: (now) => now === 14 * 60000,
			notify: async (transition, severity) => {
				alerts.push(`${transition}-${severity}`);
			},
		},
	);
	for (let i = 1; i <= 20; i++) {
		const atMs = i * 60000;
		const clock = { tenant: "one", now: () => atMs };
		if (i <= 13) {
			await watch.baseline({ ...point, atMs }, clock);
			await watch.candidate(
				{ ...point, atMs, value: i === 1 || (i >= 6 && i <= 8) ? 0.1 : 0 },
				clock,
			);
		}
		if (i < 5) continue;
		const delivery = watch.evaluate(clock);
		expect(await watch.evaluate(clock)).toBe("duplicate");
		await delivery;
	}
	expect(alerts).toEqual([
		"breach-ticket",
		"recovered-ticket",
		"missing-ticket",
		"escalated-page",
	]);
	const request = {
		subject: "sre",
		tenant: "one",
		cwd: "/work",
		camp: "camp",
		after: 0,
		limit: 2,
		signal: new AbortController().signal,
	};
	const page = await watch.health(request);
	expect(page.more).toBe(true);
	expect(page.rows).toHaveLength(2);
	expect(page.rows[0]?.evidence).toMatch(/^[0-9a-f]{64}$/);
	await expect(
		watch.health({ ...request, camp: "elsewhere" }),
	).rejects.toThrow();
	await expect(
		watch.health({ ...request, signal: AbortSignal.abort() }),
	).rejects.toThrow();
});
