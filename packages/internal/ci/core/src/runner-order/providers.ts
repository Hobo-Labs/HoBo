import type { RunnerAccessPolicy } from "../runner-access.js";
import type { MachineCatalog } from "./machine-spec.js";
export type HostedRunnerProvider = string;
export type RunnerStepKey = string;
export const RUNNER_AUTO_SIZES = [2, 4, 8, 16, 32] as const;
export type RunnerAutoSize = (typeof RUNNER_AUTO_SIZES)[number];
export const DEFAULT_RUNNER_AUTO_SIZE: RunnerAutoSize = 2;

export function runnerAutoSize(vcpus: number): RunnerAutoSize | undefined {
	return RUNNER_AUTO_SIZES.find((size) => size === vcpus);
}

export type PublicRepositoryStance = "yes" | "no" | "opt-in" | "unstated";

export type RunnerProviderEntry = Readonly<{
	displayName: string;
	accessPolicy?: RunnerAccessPolicy;
	labelPrefixes: readonly string[];
	acceptsLabel?: (label: string) => boolean;
	sizes: readonly Readonly<{ vcpus: number; label: string }>[];
	publicRepositories: PublicRepositoryStance;
	source: string;
	observedAt: string;
}>;

export type RunnerStepCatalog = Readonly<{
	hosted: ReadonlyMap<string, RunnerProviderEntry>;
	machineTypes?: MachineCatalog;
	machineLabels?: readonly string[];
	minutes?: Readonly<{
		key: string;
		acceptsLabel: (label: string) => boolean;
		sizes: readonly Readonly<{ vcpus: number; label: string }>[];
	}>;
}>;

export function runnerStepKeys(
	catalog: RunnerStepCatalog,
): readonly RunnerStepKey[] {
	return [
		"fleet",
		"machine",
		...(catalog.minutes ? [catalog.minutes.key] : []),
		...catalog.hosted.keys(),
	];
}

export function runnerStepKey(
	catalog: RunnerStepCatalog,
	text: string,
): RunnerStepKey | undefined {
	return runnerStepKeys(catalog).find((key) => key === text);
}

function prefixMatches(prefix: string, label: string): boolean {
	if (label.startsWith(prefix)) return true;
	return prefix.endsWith("-") && label === prefix.slice(0, -1);
}

export function isProviderLabel(
	catalog: RunnerStepCatalog,
	provider: HostedRunnerProvider,
	label: string,
): boolean {
	const lower = label.trim().toLowerCase();
	const entry = catalog.hosted.get(provider);
	if (!entry) return false;
	if (entry.acceptsLabel) return entry.acceptsLabel(lower);
	return entry.labelPrefixes.some((prefix) => prefixMatches(prefix, lower));
}

export function runnerProviderOfLabel(
	catalog: RunnerStepCatalog,
	label: string,
): string | undefined {
	const provider = [...catalog.hosted.keys()].find((candidate) =>
		isProviderLabel(catalog, candidate, label),
	);
	if (provider) return provider;
	return catalog.minutes?.acceptsLabel(label) ? catalog.minutes.key : undefined;
}

export function runnerLabelForSize(
	catalog: RunnerStepCatalog,
	key: RunnerStepKey,
	vcpus: number,
	runId: number | bigint,
	allowed?: readonly string[],
): string | undefined {
	const sizes =
		key === catalog.minutes?.key
			? catalog.minutes.sizes
			: key === "fleet" || key === "machine"
				? []
				: (catalog.hosted.get(key)?.sizes ?? []);
	let fit: { vcpus: number; label: string } | undefined;
	for (const size of sizes) {
		if (size.vcpus < vcpus || (fit && size.vcpus >= fit.vcpus)) continue;
		const label = size.label.replace("{run}", String(runId));
		if (allowed === undefined || allowed.includes(label))
			fit = { vcpus: size.vcpus, label };
	}
	return fit?.label;
}
