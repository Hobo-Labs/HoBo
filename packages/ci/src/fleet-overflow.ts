/** Concrete GitHub-hosted default. Never ubuntu-latest. */
// public-contract: the GitHub-hosted machine type overflow uses instead of ubuntu-latest.
export const DEFAULT_GITHUB_MACHINE_TYPE = "ubuntu-24.04";

const HOBO_JIT_LABELS = new Set(["hobo", "hobo-trunk"]);

/** The label a local box registers with (the `local` provider kind's `runsOn`). */
// public-contract: the `runs-on` label a routed job asks a local box for.
export const LOCAL_HOST_RUNNER_LABEL = "hobo-local-host";

export function isGithubLatestLabel(runsOn: string): boolean {
	return runsOn.trim().toLowerCase() === "ubuntu-latest";
}

/**
 * Overflow labels never enter hobo JIT admission.
 * True when the sole label is a concrete ARC scale-set name or GitHub-hosted
 * machine type (anything other than the hobo / hobo-trunk admission labels).
 */
export function isOverflowRunnerLabel(labels: readonly string[]): boolean {
	if (labels.length !== 1) return false;
	const label = labels[0]?.trim().toLowerCase() ?? "";
	if (label.length === 0) return false;
	return !HOBO_JIT_LABELS.has(label);
}

/**
 * Labels stamped onto queued demand for a relayed job.
 * GitHub-hosted and ARC (kubernetes + gh-actions, not the isolated worker label)
 * keep the concrete runs-on label so a later hobo pass cannot re-relay them.
 * Everything else stays on hobo / hobo-trunk.
 */
export function queuedDemandLabels(
	leaseProvider: string,
	offerBackend: string,
	offerRunsOn: string,
	originalLabels: readonly string[],
): string[] {
	const hostedGithub =
		leaseProvider === "github" &&
		offerBackend === "gh-actions" &&
		offerRunsOn.length > 0;
	const arc =
		offerBackend === "gh-actions" &&
		leaseProvider === "kubernetes" &&
		offerRunsOn !== "hobo-isolated-worker";
	if (hostedGithub || arc) return [offerRunsOn];

	const hoboLabel = originalLabels.find((label) =>
		HOBO_JIT_LABELS.has(label.trim().toLowerCase()),
	);
	return [hoboLabel ?? "hobo"];
}

/** A Vercel or box lease belongs to the isolated runner controller. */
export function shouldAbortIsolatedFleetLease(provider: string): boolean {
	return provider === "vercel" || provider === "hobo-box-worker";
}

/** The box worker owns the local Docker execution backend and label. */
export function isIsolatedFleetProvider(
	provider: string,
	backend: string,
	runsOn: string,
): boolean {
	return (
		provider === "hobo-box-worker" &&
		backend === "isolated-container" &&
		runsOn === "hobo-isolated-worker"
	);
}
