import {
	assertAllowedEndpoint,
	guardTransport,
	type HttpTransport,
	type TransportGuardPolicy,
} from "@hobo/core";
import type { ReleaseMonitorOptions } from "./observations.js";
import { createReleaseWatch } from "./watch.js";

export type AvailabilityRoute = Readonly<{
	baseline: string;
	candidate: string;
	http: HttpTransport;
	egress: TransportGuardPolicy;
}>;

export function createAvailabilityProbe(
	options: Omit<ReleaseMonitorOptions, "layer" | "metric">,
	policy: Parameters<typeof createReleaseWatch>[1],
	route: AvailabilityRoute,
) {
	const { tenant } = options;
	const watch = createReleaseWatch(
		{ ...options, layer: "infrastructure", metric: "health" },
		policy,
	);
	const egress = {
		...route.egress,
		allowedHosts: [...route.egress.allowedHosts],
		allowedPathPrefixes: [...route.egress.allowedPathPrefixes],
		maxTimeoutMs: Math.min(route.egress.maxTimeoutMs, 5000),
		maxResponseBytes: Math.min(route.egress.maxResponseBytes, 1024),
	};
	function endpoint(raw: string) {
		const url = assertAllowedEndpoint(raw, egress);
		if (url.search || url.hash || url.username || url.password)
			throw new RangeError("Unscoped probe URL");
		return url.href;
	}
	const baseline = endpoint(route.baseline);
	const candidate = endpoint(route.candidate);
	if (baseline === candidate || policy.limit <= 0 || policy.limit > 1)
		throw new RangeError(
			"Distinct cohort routes and availability target required",
		);
	const http = guardTransport(route.http, egress);
	let pending = false;
	let last = -1;
	type Context = Parameters<typeof watch.evaluate>[0];
	type Look = boolean | "unknown" | "unavailable";
	type Looks = Readonly<{ baseline: Look; candidate: Look }>;
	async function look(url: string): Promise<Look> {
		try {
			const { status } = await http({
				url,
				method: "HEAD",
				headers: {},
				timeoutMs: egress.maxTimeoutMs,
				maxResponseBytes: egress.maxResponseBytes,
			});
			const ok = status >= 200 && status < 300;
			return ok || (status >= 500 && status < 600) ? ok : "unknown";
		} catch {
			return "unavailable";
		}
	}
	async function read(): Promise<Looks> {
		const [a, b] = await Promise.all([look(baseline), look(candidate)]);
		return { baseline: a, candidate: b };
	}
	async function record(looks: Looks, atMs: number, ctx: Context) {
		const sample = (look: Look, observe: typeof watch.baseline) =>
			ctx.signal?.aborted
				? "denied"
				: look === true || look === false
					? observe(
							{
								attributes: {},
								traffic: 1,
								unit: "1",
								atMs,
								value: look ? 1 : 0,
							},
							ctx,
						)
					: look;
		const [a, b] = await Promise.all([
			sample(looks.baseline, watch.baseline),
			sample(looks.candidate, watch.candidate),
		]);
		return { baseline: a, candidate: b };
	}
	async function tick(ctx: Context) {
		if (ctx.tenant !== tenant || ctx.signal?.aborted) return "denied";
		const now = ctx.now();
		if (!Number.isSafeInteger(now) || now < 0) return "invalid";
		const atMs = Math.floor(now / 60000) * 60000;
		if (pending || atMs <= last) return "duplicate";
		pending = true;
		try {
			const samples = await record(await read(), atMs, ctx);
			if (ctx.signal?.aborted) return "denied";
			last = atMs;
			const alert = await watch.evaluate({ ...ctx, tenant, now: () => now });
			return { ...samples, alert };
		} finally {
			pending = false;
		}
	}
	const { binding, layer, metric, health, evaluate } = watch;
	return Object.freeze({
		binding,
		layer,
		metric,
		health,
		evaluate,
		read,
		record,
		tick,
	});
}
