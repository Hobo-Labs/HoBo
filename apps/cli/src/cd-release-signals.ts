import type { CampId, CredentialResolver, SetRecord } from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import { readPrometheusMinute } from "@hobo/cd-source-adapters";
import type { HttpTransport } from "@hobo/core";
import type { CdMinuteErrors } from "./_generated/cue/hobo/types.js";
import { signalBackend } from "./signal-monitor.js";

export type ReleaseErrors = Readonly<{ rate: number; requests: number }>;

export function releaseErrorReader(
	errors: CdMinuteErrors,
	host: Readonly<{ http: HttpTransport; credentials: CredentialResolver }>,
) {
	return async (
		buildId: string,
		atMs: number,
	): Promise<ReleaseErrors | undefined> => {
		const backend = await signalBackend(errors, host);
		const read = async (query: string) => {
			const sample = await readPrometheusMinute(backend, {
				query: query.replaceAll("$build", buildId),
				atMs,
			});
			return sample.ok ? sample.value : undefined;
		};
		const [rate, requests] = await Promise.all([
			read(errors.rate),
			read(errors.requests),
		]);
		return rate === undefined || requests === undefined
			? undefined
			: { rate, requests: Math.round(requests) };
	};
}

export async function releasePair(
	cd: ComposedContinuousDelivery,
	{ campId, promotionId }: Readonly<{ campId: CampId; promotionId: string }>,
	target: SetRecord,
	prior: SetRecord,
) {
	const [camp, app] = await Promise.all([
		cd.topology.camp(campId),
		cd.build.get(target.buildId as Parameters<typeof cd.build.get>[0]),
	]);
	const service = app?.manifest?.bindle
		.replace(/[^A-Za-z0-9_.:-]/gu, ".")
		.replace(/^[^A-Za-z0-9]+/u, "");
	if (!camp || !service) return undefined;
	const release = (set: SetRecord, promotion: string) => ({
		version: set.setId,
		revision: set.setId,
		digest: set.buildId,
		commit: set.resolvedSetDigest.replace(/^sha256:/u, ""),
		ciRun: set.gateDecisionId,
		promotionId: promotion,
	});
	return {
		project: camp.yardId,
		service,
		deployment: {
			stationId: camp.stationId,
			yardId: camp.yardId,
			campId,
			provider: camp.provider,
			region: camp.regions[0] ?? "local",
			baseline: release(prior, prior.setId),
			candidate: release(target, promotionId),
		},
	};
}
