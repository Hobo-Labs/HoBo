import {
	type DockerCommandResult,
	jobDiskSamplePath,
	runnerDiskHeadroomBytes,
} from "./runner-job-disk-prune.mts";

const GIB = 1024 * 1024 * 1024;
const DOCKER_ROOT_FORMAT = "{{.DockerRootDir}}";

export type ReleaseOciDiskGuardIo = Readonly<{
	sample: (path: string) => number;
	docker: (args: readonly string[]) => DockerCommandResult;
	dockerAvailable: boolean;
	writePath: string;
	log: (message: string) => void;
	warn: (message: string) => void;
}>;

type DiskLabel = "dockerRoot" | "workspace";

type DiskSample = Readonly<{
	label: DiskLabel;
	path: string | undefined;
	availableBytes: number | undefined;
}>;

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function commandOk(result: DockerCommandResult): boolean {
	return result.error === undefined && result.status === 0;
}

function commandDetail(result: DockerCommandResult): string {
	return (
		result.error ??
		(result.stderr.trim() || `status ${result.status ?? "unknown"}`)
	);
}

function releaseBuilderCacheCap(
	env: Readonly<Record<string, string | undefined>>,
): string {
	return (
		env.HOBO_RELEASE_BUILDER_CACHE_CAP ??
		env.HOBO_CI_WORKER_BUILDER_CACHE_CAP ??
		"2GB"
	);
}

function formatGib(bytes: number): string {
	const whole = bytes / GIB;
	if (Number.isInteger(whole)) return `${whole} GiB`;
	return `${whole.toFixed(2)} GiB`;
}

function dockerDataRoot(io: ReleaseOciDiskGuardIo): string | undefined {
	const result = io.docker(["info", "-f", DOCKER_ROOT_FORMAT]);
	if (!commandOk(result)) {
		io.warn(
			`release-oci-disk-guard: docker info failed: ${commandDetail(result)}`,
		);
		return undefined;
	}
	const path = result.stdout.trim();
	if (!path.startsWith("/") || /\s/u.test(path)) {
		io.warn("release-oci-disk-guard: invalid DockerRootDir");
		return undefined;
	}
	return path;
}

function takeSample(
	io: ReleaseOciDiskGuardIo,
	label: DiskLabel,
	path: string | undefined,
): DiskSample {
	if (path === undefined) return { label, path, availableBytes: undefined };
	try {
		return { label, path, availableBytes: io.sample(path) };
	} catch (error) {
		io.warn(
			`release-oci-disk-guard: df sample failed path=${path}: ${errorText(error)}`,
		);
		return { label, path, availableBytes: undefined };
	}
}

function formatSample(sample: DiskSample): string {
	if (sample.path === undefined) return `${sample.label}=unavailable`;
	const avail =
		sample.availableBytes === undefined
			? "unavailable"
			: String(sample.availableBytes);
	return `${sample.label}=${sample.path} avail=${avail}`;
}

function logDf(
	io: ReleaseOciDiskGuardIo,
	phase: "before" | "after",
	dockerRoot: DiskSample,
	workspace: DiskSample,
	need: number,
): void {
	io.log(
		`release-oci-disk-guard: ${phase} df ${formatSample(dockerRoot)} ${formatSample(workspace)} need=${need}`,
	);
}

function belowHeadroom(sample: DiskSample, need: number): boolean {
	return sample.availableBytes !== undefined && sample.availableBytes < need;
}

function lowSamples(
	samples: readonly DiskSample[],
	need: number,
): DiskSample[] {
	return samples.filter((sample) => belowHeadroom(sample, need));
}

function runChecked(
	io: ReleaseOciDiskGuardIo,
	args: readonly string[],
	failure: string,
): void {
	const result = io.docker(args);
	if (!commandOk(result)) {
		io.warn(`release-oci-disk-guard: ${failure}: ${commandDetail(result)}`);
	}
}

function safePrune(
	io: ReleaseOciDiskGuardIo,
	cap: string,
	pruneBuilderCache: boolean,
): void {
	if (pruneBuilderCache) {
		runChecked(
			io,
			["builder", "prune", "-f", "--keep-storage", cap],
			"builder prune failed",
		);
	}
	runChecked(io, ["image", "prune", "-f"], "dangling image prune failed");
	runChecked(io, ["volume", "prune", "-f"], "unused volume prune failed");
}

function requiredImageRefs(options: ReleaseOciDiskGuardOptions): string[] {
	const seen = new Set<string>();
	const refs: string[] = [];
	for (const ref of options.requiredImageRefs ?? []) {
		const trimmed = ref.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		refs.push(trimmed);
	}
	return refs;
}

function requireImages(
	io: ReleaseOciDiskGuardIo,
	refs: readonly string[],
	when: string,
): void {
	for (const ref of refs) {
		const result = io.docker(["image", "inspect", ref]);
		if (!commandOk(result)) {
			throw new Error(
				`release OCI build refused: required image ${ref} is missing ${when}: ${commandDetail(result)}. Remediation: rebuild the candidate; do not continue the build.`,
			);
		}
	}
}

function pruneDescription(cap: string, pruneBuilderCache: boolean): string {
	if (pruneBuilderCache) {
		return `builder cache capped at ${cap}, dangling images, unused volumes`;
	}
	return "dangling images and unused volumes only; builder cache was not pruned so required candidate tags could survive";
}

function refusalError(
	low: readonly DiskSample[],
	need: number,
	cap: string,
	pruneBuilderCache: boolean,
): Error {
	const details = low
		.map((sample) => {
			const avail = sample.availableBytes ?? 0;
			return `${sample.label}=${sample.path ?? "unknown"} available=${avail} (${formatGib(avail)})`;
		})
		.join("; ");
	return new Error(
		`release OCI build refused: ${details} still below required headroom ${need} (${formatGib(need)}) after a safe prune already ran (${pruneDescription(cap, pruneBuilderCache)}). Remediation: free disk on this runner or run the release OCI job on a runner with enough headroom; do not continue the build.`,
	);
}

export type ReleaseOciDiskGuardOptions = Readonly<{
	/** Local image refs that must still exist after any prune (dependency and export candidates). */
	requiredImageRefs?: readonly string[];
}>;

export function ensureReleaseOciDiskHeadroom(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	io: ReleaseOciDiskGuardIo,
	options: ReleaseOciDiskGuardOptions = {},
): void {
	const headroomBytes = runnerDiskHeadroomBytes(
		env.HOBO_CI_RUNNER_DISK_HEADROOM_GB,
	);
	if (env.RUNNER_ENVIRONMENT !== "self-hosted") {
		io.warn(
			`release-oci-disk-guard: not self-hosted (RUNNER_ENVIRONMENT=${env.RUNNER_ENVIRONMENT ?? "unset"}); skipping disk headroom check need=${headroomBytes}`,
		);
		return;
	}
	if (!io.dockerAvailable) {
		io.warn(
			`release-oci-disk-guard: docker unavailable; skipping disk headroom check need=${headroomBytes}`,
		);
		return;
	}
	const cap = releaseBuilderCacheCap(env);
	const refs = requiredImageRefs(options);
	const pruneBuilderCache = refs.length === 0;
	const writePath =
		io.writePath.trim() || jobDiskSamplePath(env.GITHUB_WORKSPACE, cwd);
	const dockerRootPath = dockerDataRoot(io);
	const beforeDocker = takeSample(io, "dockerRoot", dockerRootPath);
	const beforeWorkspace = takeSample(io, "workspace", writePath);
	logDf(io, "before", beforeDocker, beforeWorkspace, headroomBytes);
	const lowBefore = lowSamples([beforeDocker, beforeWorkspace], headroomBytes);
	if (lowBefore.length === 0) {
		if (
			beforeDocker.availableBytes !== undefined ||
			beforeWorkspace.availableBytes !== undefined
		) {
			io.log("release-oci-disk-guard: headroom ok");
		}
		requireImages(io, refs, "during the disk headroom check");
		return;
	}
	io.log(
		pruneBuilderCache
			? `release-oci-disk-guard: headroom low ${lowBefore.map((sample) => sample.label).join(",")}; pruning builder cache, dangling images, and unused volumes`
			: `release-oci-disk-guard: headroom low ${lowBefore.map((sample) => sample.label).join(",")}; pruning dangling images and unused volumes only (builder cache left intact to keep required images: ${refs.join(", ")})`,
	);
	safePrune(io, cap, pruneBuilderCache);
	requireImages(io, refs, "after the disk-headroom prune");
	const afterDocker = takeSample(io, "dockerRoot", dockerRootPath);
	const afterWorkspace = takeSample(io, "workspace", writePath);
	logDf(io, "after", afterDocker, afterWorkspace, headroomBytes);
	const lowAfter = lowSamples([afterDocker, afterWorkspace], headroomBytes);
	if (lowAfter.length === 0) {
		io.log("release-oci-disk-guard: headroom recovered");
		return;
	}
	throw refusalError(lowAfter, headroomBytes, cap, pruneBuilderCache);
}
