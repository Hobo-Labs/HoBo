import { ciRunnerImageVersion } from "./ci-runner-contract.mts";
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
	phase: "before" | "after" | "after-toolchain",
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

function lowAfterPrune(
	before: readonly DiskSample[],
	after: readonly DiskSample[],
	need: number,
): DiskSample[] {
	const prior = new Map(before.map((sample) => [sample.label, sample]));
	const low: DiskSample[] = [];
	for (const sample of after) {
		const previous = prior.get(sample.label);
		if (
			previous !== undefined &&
			belowHeadroom(previous, need) &&
			sample.availableBytes === undefined
		) {
			low.push(previous);
			continue;
		}
		if (belowHeadroom(sample, need)) low.push(sample);
	}
	return low;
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

function safePrune(io: ReleaseOciDiskGuardIo): void {
	runChecked(io, ["image", "prune", "-f"], "dangling image prune failed");
}

const IMAGE_LS_FORMAT = "{{.Repository}}\t{{.Tag}}\t{{.ID}}";
const CONTENT_KEY = /^v[0-9a-f]{12}$/u;
const TOOLCHAIN_REPOS = new Set(["hobo-ci-deps", "hobo-ci-worker"]);
const FLOATING_TAGS = new Set(["local", "latest"]);

type ListedImage = Readonly<{
	repository: string;
	tag: string;
	id: string;
}>;

function repoBasename(repository: string): string {
	const slash = repository.lastIndexOf("/");
	return slash === -1 ? repository : repository.slice(slash + 1);
}

function isToolchainRepository(repository: string): boolean {
	return TOOLCHAIN_REPOS.has(repoBasename(repository));
}

function canonicalImageId(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/^sha256:/u, "");
}

function imageIdsMatch(left: string, right: string): boolean {
	const a = canonicalImageId(left);
	const b = canonicalImageId(right);
	if (a === "" || b === "") return false;
	if (a === b) return true;
	const short = a.length < b.length ? a : b;
	const long = a.length < b.length ? b : a;
	return /^[0-9a-f]{12,}$/u.test(short) && long.startsWith(short);
}

function idIsProtected(id: string, protectedIds: readonly string[]): boolean {
	return protectedIds.some((protectedId) => imageIdsMatch(id, protectedId));
}

function addImageId(ids: string[], id: string | undefined): void {
	if (id === undefined || id === "") return;
	if (idIsProtected(id, ids)) return;
	ids.push(id);
}

function refWithoutDigest(ref: string): string {
	const at = ref.lastIndexOf("@sha256:");
	return at === -1 ? ref : ref.slice(0, at);
}

function contentKeyFromImageRef(ref: string): string | undefined {
	const tagged = refWithoutDigest(ref);
	const colon = tagged.lastIndexOf(":");
	if (colon === -1) return undefined;
	const tag = tagged.slice(colon + 1);
	return CONTENT_KEY.test(tag) ? tag : undefined;
}

function refMatchesListed(
	ref: string,
	repository: string,
	tag: string,
): boolean {
	if (tag === "<none>") return false;
	const bare = refWithoutDigest(ref);
	const named = `${repository}:${tag}`;
	return bare === named || bare.endsWith(`/${named}`);
}

function depsTagMatchesWorkerKey(tag: string, key: string): boolean {
	return tag === key || tag.startsWith(`${key}-`);
}

function workerTagMatchesWorkerKey(tag: string, key: string): boolean {
	return tag === key || tag.startsWith(`${key}-`) || tag.endsWith(`-${key}`);
}

function addContentKey(keys: string[], key: string | undefined): void {
	if (key === undefined || !CONTENT_KEY.test(key) || keys.includes(key)) return;
	keys.push(key);
}

function checkoutWorkerKey(cwd: string): string | undefined {
	try {
		const version = ciRunnerImageVersion(cwd);
		return CONTENT_KEY.test(version) ? version : undefined;
	} catch {
		return undefined;
	}
}

function parseListedImages(stdout: string): ListedImage[] {
	const images: ListedImage[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (line === "") continue;
		const parts = line.split("\t");
		const repository = parts[0];
		const tag = parts[1];
		const id = parts[2]?.trim();
		if (
			repository === undefined ||
			tag === undefined ||
			id === undefined ||
			repository === "" ||
			tag === "" ||
			id === ""
		) {
			continue;
		}
		images.push({ repository, tag, id });
	}
	return images;
}

function listImages(io: ReleaseOciDiskGuardIo): ListedImage[] | undefined {
	const result = io.docker([
		"image",
		"ls",
		"--no-trunc",
		"--format",
		IMAGE_LS_FORMAT,
	]);
	if (!commandOk(result)) {
		io.warn(
			`release-oci-disk-guard: toolchain image list failed: ${commandDetail(result)}`,
		);
		return undefined;
	}
	return parseListedImages(result.stdout);
}

function lookupImageId(
	io: ReleaseOciDiskGuardIo,
	ref: string,
): string | undefined {
	const result = io.docker(["image", "inspect", "--format", "{{.Id}}", ref]);
	if (!commandOk(result)) return undefined;
	const id = result.stdout.trim();
	if (id === "" || /\s/u.test(id)) return undefined;
	return id;
}

function seedProtectedIds(
	io: ReleaseOciDiskGuardIo,
	images: readonly ListedImage[],
	required: readonly string[],
	workerRef: string,
): string[] {
	const ids: string[] = [];
	const refs = workerRef === "" ? required : [workerRef, ...required];
	for (const ref of refs) {
		const listed = images.find((image) =>
			refMatchesListed(ref, image.repository, image.tag),
		);
		addImageId(ids, listed?.id ?? lookupImageId(io, ref));
	}
	return ids;
}

function toolchainContentKeys(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	images: readonly ListedImage[],
	protectedIds: readonly string[],
): string[] {
	const keys: string[] = [];
	const workerRef = env.HOBO_CI_WORKER_IMAGE_REF?.trim() ?? "";
	// A digest ref (ghcr.io/<repo>/hobo-ci-worker@sha256:<64 hex>) has no
	// content key. The key is the v<12 hex> tag on that image, else this
	// checkout's worker version when the build step did not receive the ref.
	if (workerRef !== "") addContentKey(keys, contentKeyFromImageRef(workerRef));
	for (const image of images) {
		if (repoBasename(image.repository) !== "hobo-ci-worker") continue;
		if (!CONTENT_KEY.test(image.tag)) continue;
		if (!idIsProtected(image.id, protectedIds)) continue;
		addContentKey(keys, image.tag);
	}
	if (keys.length === 0) addContentKey(keys, checkoutWorkerKey(cwd));
	return keys;
}

function protectKeyImageIds(
	images: readonly ListedImage[],
	keys: readonly string[],
	ids: string[],
): void {
	for (const image of images) {
		if (!isToolchainRepository(image.repository)) continue;
		if (image.tag === "<none>" || FLOATING_TAGS.has(image.tag)) continue;
		const base = repoBasename(image.repository);
		const shares = keys.some((key) =>
			base === "hobo-ci-deps"
				? depsTagMatchesWorkerKey(image.tag, key)
				: workerTagMatchesWorkerKey(image.tag, key),
		);
		if (shares) addImageId(ids, image.id);
	}
}

function toolchainImageKept(
	image: ListedImage,
	keys: readonly string[],
	required: readonly string[],
	workerRef: string,
	protectedIds: readonly string[],
): boolean {
	if (idIsProtected(image.id, protectedIds)) return true;
	if (image.tag === "<none>") return false;
	if (
		required.some((ref) => refMatchesListed(ref, image.repository, image.tag))
	) {
		return true;
	}
	if (
		workerRef !== "" &&
		refMatchesListed(workerRef, image.repository, image.tag)
	) {
		return true;
	}
	if (FLOATING_TAGS.has(image.tag)) return false;
	const base = repoBasename(image.repository);
	return keys.some((key) =>
		base === "hobo-ci-deps"
			? depsTagMatchesWorkerKey(image.tag, key)
			: workerTagMatchesWorkerKey(image.tag, key),
	);
}

function isSafeRmTarget(target: string): boolean {
	return target !== "" && !target.startsWith("-") && !/\s/u.test(target);
}

function idTaggedInOtherRepository(
	id: string,
	images: readonly ListedImage[],
): boolean {
	return images.some(
		(image) =>
			image.tag !== "<none>" &&
			!isToolchainRepository(image.repository) &&
			imageIdsMatch(image.id, id),
	);
}

function pruneStaleCiToolchainImages(
	io: ReleaseOciDiskGuardIo,
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	required: readonly string[],
): void {
	const images = listImages(io);
	if (images === undefined) return;
	const workerRef = env.HOBO_CI_WORKER_IMAGE_REF?.trim() ?? "";
	const protectedIds = seedProtectedIds(io, images, required, workerRef);
	const keys = toolchainContentKeys(env, cwd, images, protectedIds);
	if (keys.length === 0) {
		io.warn(
			"release-oci-disk-guard: current toolchain content key unavailable; leaving hobo-ci-deps and hobo-ci-worker images in place",
		);
		return;
	}
	protectKeyImageIds(images, keys, protectedIds);
	const removed: string[] = [];
	const seen = new Set<string>();
	let kept = 0;
	for (const image of images) {
		if (!isToolchainRepository(image.repository)) continue;
		if (
			toolchainImageKept(image, keys, required, workerRef, protectedIds) ||
			(image.tag === "<none>" && idTaggedInOtherRepository(image.id, images))
		) {
			kept += 1;
			continue;
		}
		const target =
			image.tag === "<none>" ? image.id : `${image.repository}:${image.tag}`;
		if (!isSafeRmTarget(target)) {
			io.warn("release-oci-disk-guard: skipped unsafe toolchain image ref");
			continue;
		}
		if (seen.has(target)) continue;
		seen.add(target);
		const result = io.docker(["image", "rm", target]);
		if (!commandOk(result)) {
			io.warn(
				`release-oci-disk-guard: stale toolchain image rm failed ref=${target}: ${commandDetail(result)}`,
			);
			continue;
		}
		removed.push(target);
	}
	io.log(
		`release-oci-disk-guard: stale toolchain prune removed=${removed.length} kept=${kept} refs=${removed.join(" ")}`,
	);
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
		const result = io.docker(["image", "inspect", "--format", "{{.Id}}", ref]);
		if (!commandOk(result)) {
			throw new Error(
				`release OCI build refused: required image ${ref} is missing ${when}: ${commandDetail(result)}. Remediation: rebuild the candidate; do not continue the build.`,
			);
		}
	}
}

function refusalError(low: readonly DiskSample[], need: number): Error {
	const details = low
		.map((sample) => {
			const avail = sample.availableBytes ?? 0;
			return `${sample.label}=${sample.path ?? "unknown"} available=${avail} (${formatGib(avail)})`;
		})
		.join("; ");
	return new Error(
		`release OCI build refused: ${details} still below required headroom ${need} (${formatGib(need)}) after a safe prune already ran (dangling images, then stale hobo-ci-deps and hobo-ci-worker tags; builder cache and unused volumes were not pruned so candidate tags and other jobs' volumes on the shared daemon could survive). Remediation: free disk on this runner or run the release OCI job on a runner with enough headroom; do not continue the build.`,
	);
}

export type ReleaseOciDiskGuardOptions = Readonly<{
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
	const refs = requiredImageRefs(options);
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
		`release-oci-disk-guard: headroom low ${lowBefore.map((sample) => sample.label).join(",")}; pruning dangling images, then stale hobo-ci-deps and hobo-ci-worker images if headroom stays low (builder cache and unused volumes left intact so candidate tags and other jobs' volumes on the shared daemon can survive)`,
	);
	safePrune(io);
	requireImages(io, refs, "after the disk-headroom prune");
	const afterDocker = takeSample(io, "dockerRoot", dockerRootPath);
	const afterWorkspace = takeSample(io, "workspace", writePath);
	logDf(io, "after", afterDocker, afterWorkspace, headroomBytes);
	const lowAfter = lowAfterPrune(
		[beforeDocker, beforeWorkspace],
		[afterDocker, afterWorkspace],
		headroomBytes,
	);
	if (lowAfter.length === 0) {
		io.log("release-oci-disk-guard: headroom recovered");
		return;
	}
	pruneStaleCiToolchainImages(io, env, cwd, refs);
	const afterToolchainDocker = takeSample(io, "dockerRoot", dockerRootPath);
	const afterToolchainWorkspace = takeSample(io, "workspace", writePath);
	logDf(
		io,
		"after-toolchain",
		afterToolchainDocker,
		afterToolchainWorkspace,
		headroomBytes,
	);
	const stillLow = lowAfterPrune(
		lowAfter,
		[afterToolchainDocker, afterToolchainWorkspace],
		headroomBytes,
	);
	if (stillLow.length === 0) {
		io.log("release-oci-disk-guard: headroom recovered");
		return;
	}
	throw refusalError(stillLow, headroomBytes);
}
