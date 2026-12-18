import { isDeepStrictEqual } from "node:util";
import { ciRunnerImageVersion } from "./ci-runner-contract.mts";
import { uniqueEntries } from "./input-schemas.mts";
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
	const prior = uniqueEntries(
		before,
		(sample) => sample.label,
		isDeepStrictEqual,
	);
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

function unionLowSamples(
	first: readonly DiskSample[],
	second: readonly DiskSample[],
): DiskSample[] {
	const merged = new Map<DiskLabel, DiskSample>();
	for (const sample of [...first, ...second]) {
		if (!merged.has(sample.label)) merged.set(sample.label, sample);
	}
	return [...merged.values()];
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

const IMAGE_LS_FORMAT = "{{.Repository}} {{.Tag}} {{.ID}}";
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

function listedImageRef(image: ListedImage): string {
	return `${image.repository}:${image.tag}`;
}

function exactListedRef(ref: string, image: ListedImage): boolean {
	if (image.tag === "<none>") return false;
	return refWithoutDigest(ref) === listedImageRef(image);
}

function suffixListedRef(ref: string, image: ListedImage): boolean {
	if (image.tag === "<none>") return false;
	const bare = refWithoutDigest(ref);
	const named = listedImageRef(image);
	return bare !== named && bare.endsWith(`/${named}`);
}

function listedRowsMatchingRef(
	ref: string,
	images: readonly ListedImage[],
): ListedImage[] {
	const exact = images.filter((image) => exactListedRef(ref, image));
	if (exact.length > 0) return exact;
	return images.filter((image) => suffixListedRef(ref, image));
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

function parseListedImageLine(line: string): ListedImage | undefined {
	const [repository, tag, id, ...rest] = line.split(/\s+/u);
	if (
		repository === undefined ||
		tag === undefined ||
		id === undefined ||
		rest.length > 0 ||
		repository === "" ||
		tag === "" ||
		id === ""
	) {
		return undefined;
	}
	return { repository, tag, id };
}

function parseListedImages(stdout: string): ListedImage[] {
	const images: ListedImage[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (line === "") continue;
		const image = parseListedImageLine(line);
		if (image !== undefined) images.push(image);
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
	const images = parseListedImages(result.stdout);
	if (images.length === 0) {
		io.warn("release-oci-disk-guard: toolchain image list empty");
		return undefined;
	}
	return images;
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

type SeededProtection = Readonly<{
	ids: string[];
	unresolvedRefs: number;
}>;

function seedProtectedIds(
	io: ReleaseOciDiskGuardIo,
	images: readonly ListedImage[],
	required: readonly string[],
	workerRef: string,
): SeededProtection {
	const ids: string[] = [];
	let unresolvedRefs = 0;
	const refs = workerRef === "" ? required : [workerRef, ...required];
	for (const ref of refs) {
		const matches = listedRowsMatchingRef(ref, images);
		for (const match of matches) addImageId(ids, match.id);
		if (matches.length === 1) continue;
		const inspected = lookupImageId(io, ref);
		if (inspected === undefined && matches.length === 0) unresolvedRefs += 1;
		addImageId(ids, inspected);
	}
	return { ids, unresolvedRefs };
}

function addContentKeyFromTaggedWorkerRef(
	keys: string[],
	workerRef: string,
): void {
	if (workerRef === "") return;
	addContentKey(keys, contentKeyFromImageRef(workerRef));
}

function addContentKeysFromProtectedWorkerTags(
	keys: string[],
	images: readonly ListedImage[],
	protectedIds: readonly string[],
): void {
	for (const image of images) {
		if (repoBasename(image.repository) !== "hobo-ci-worker") continue;
		if (!CONTENT_KEY.test(image.tag)) continue;
		if (!idIsProtected(image.id, protectedIds)) continue;
		addContentKey(keys, image.tag);
	}
}

function addCheckoutWorkerContentKeyWhenNoneResolved(
	keys: string[],
	cwd: string,
): void {
	if (keys.length > 0) return;
	addContentKey(keys, checkoutWorkerKey(cwd));
}

function toolchainContentKeys(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	images: readonly ListedImage[],
	protectedIds: readonly string[],
): string[] {
	const keys: string[] = [];
	const workerRef = env.HOBO_CI_WORKER_IMAGE_REF?.trim() ?? "";
	addContentKeyFromTaggedWorkerRef(keys, workerRef);
	addContentKeysFromProtectedWorkerTags(keys, images, protectedIds);
	addCheckoutWorkerContentKeyWhenNoneResolved(keys, cwd);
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
	if (image.tag !== "<none>" && FLOATING_TAGS.has(image.tag)) return true;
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

const IMAGE_ID_RM_TARGET = /^(sha256:)?[0-9a-f]{12,64}$/u;

function danglingImageRmTarget(id: string): string | undefined {
	const target = id.trim();
	return IMAGE_ID_RM_TARGET.test(target) ? target : undefined;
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

function protectFloatingToolchainImageIds(
	images: readonly ListedImage[],
	ids: string[],
): void {
	for (const image of images) {
		if (!isToolchainRepository(image.repository)) continue;
		if (!FLOATING_TAGS.has(image.tag)) continue;
		addImageId(ids, image.id);
	}
}

function removeStaleToolchainImage(
	io: ReleaseOciDiskGuardIo,
	target: string,
	removed: string[],
	refused: string[],
	seen: Set<string>,
): void {
	if (!isSafeRmTarget(target)) {
		io.warn("release-oci-disk-guard: skipped unsafe toolchain image ref");
		return;
	}
	if (seen.has(target)) return;
	seen.add(target);
	const result = io.docker(["image", "rm", "--no-prune", target]);
	if (!commandOk(result)) {
		io.warn(
			`release-oci-disk-guard: stale toolchain image rm failed ref=${target}: ${commandDetail(result)}`,
		);
		refused.push(target);
		return;
	}
	removed.push(target);
}

type StaleTaggedPass = Readonly<{ dangling: ListedImage[]; kept: number }>;

function removeStaleTaggedToolchainImages(
	io: ReleaseOciDiskGuardIo,
	images: readonly ListedImage[],
	keys: readonly string[],
	required: readonly string[],
	workerRef: string,
	protectedIds: string[],
	removed: string[],
	refused: string[],
	seen: Set<string>,
): StaleTaggedPass {
	const dangling: ListedImage[] = [];
	let kept = 0;
	for (const image of images) {
		if (!isToolchainRepository(image.repository)) continue;
		const keptRow =
			toolchainImageKept(image, keys, required, workerRef, protectedIds) ||
			(image.tag === "<none>" && idTaggedInOtherRepository(image.id, images));
		if (image.tag === "<none>") {
			if (keptRow) kept += 1;
			else dangling.push(image);
			continue;
		}
		if (keptRow) {
			addImageId(protectedIds, image.id);
			kept += 1;
			continue;
		}
		removeStaleToolchainImage(
			io,
			`${image.repository}:${image.tag}`,
			removed,
			refused,
			seen,
		);
	}
	return { dangling, kept };
}

function removeDanglingToolchainImagesById(
	io: ReleaseOciDiskGuardIo,
	images: readonly ListedImage[],
	dangling: readonly ListedImage[],
	protectedIds: readonly string[],
	removed: string[],
	refused: string[],
	seen: Set<string>,
): number {
	let kept = 0;
	for (const image of dangling) {
		if (
			idIsProtected(image.id, protectedIds) ||
			idTaggedInOtherRepository(image.id, images)
		) {
			kept += 1;
			continue;
		}
		const target = danglingImageRmTarget(image.id);
		if (target === undefined) {
			io.warn("release-oci-disk-guard: skipped unsafe toolchain image ref");
			continue;
		}
		removeStaleToolchainImage(io, target, removed, refused, seen);
	}
	return kept;
}

function pruneStaleCiToolchainImages(
	io: ReleaseOciDiskGuardIo,
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	required: readonly string[],
): ToolchainStageOutcome {
	const images = listImages(io);
	if (images === undefined) return { kind: "list-failed-or-empty" };
	const workerRef = env.HOBO_CI_WORKER_IMAGE_REF?.trim() ?? "";
	const seeded = seedProtectedIds(io, images, required, workerRef);
	if (seeded.unresolvedRefs > 0) {
		io.warn(
			"release-oci-disk-guard: a required or worker image ref could not be resolved to an image id; leaving hobo-ci-deps and hobo-ci-worker images in place",
		);
		return { kind: "key-unresolved" };
	}
	const protectedIds = seeded.ids;
	const keys = toolchainContentKeys(env, cwd, images, protectedIds);
	if (keys.length === 0) {
		io.warn(
			"release-oci-disk-guard: current toolchain content key unavailable; leaving hobo-ci-deps and hobo-ci-worker images in place",
		);
		return { kind: "key-unresolved" };
	}
	protectKeyImageIds(images, keys, protectedIds);
	protectFloatingToolchainImageIds(images, protectedIds);
	const removed: string[] = [];
	const refused: string[] = [];
	const seen = new Set<string>();
	const tagged = removeStaleTaggedToolchainImages(
		io,
		images,
		keys,
		required,
		workerRef,
		protectedIds,
		removed,
		refused,
		seen,
	);
	const kept =
		tagged.kept +
		removeDanglingToolchainImagesById(
			io,
			images,
			tagged.dangling,
			protectedIds,
			removed,
			refused,
			seen,
		);
	io.log(
		`release-oci-disk-guard: stale toolchain prune removed=${removed.length} refused=${refused.length} kept=${kept} refs=${removed.join(" ")}`,
	);
	return {
		kind: "pruned",
		removed: removed.length,
		refused: refused.length,
	};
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

type ToolchainStageOutcome = Readonly<
	| { readonly kind: "skipped-headroom" }
	| { readonly kind: "root-unavailable" }
	| { readonly kind: "list-failed-or-empty" }
	| { readonly kind: "key-unresolved" }
	| {
			readonly kind: "pruned";
			readonly removed: number;
			readonly refused: number;
	  }
>;

function refusalStageClause(outcome: ToolchainStageOutcome): string {
	const tags = "stale hobo-ci-deps and hobo-ci-worker tags";
	switch (outcome.kind) {
		case "skipped-headroom":
			return `${tags} not attempted; skipped because the docker data root has headroom`;
		case "root-unavailable":
			return `${tags} not attempted; docker data root sample unavailable`;
		case "list-failed-or-empty":
			return `${tags} not attempted; list failed or empty`;
		case "key-unresolved":
			return `${tags} not attempted; key unresolved`;
		case "pruned":
			return `${tags} removed ${outcome.removed}, refused ${outcome.refused}`;
	}
}

function refusalPruneDetail(outcome: ToolchainStageOutcome): string {
	return `dangling images; ${refusalStageClause(outcome)}; builder cache and unused volumes were not pruned so candidate tags and other jobs' volumes on the shared daemon could survive`;
}

function refusalError(
	low: readonly DiskSample[],
	need: number,
	outcome: ToolchainStageOutcome,
): Error {
	const details = low
		.map((sample) => {
			const avail = sample.availableBytes ?? 0;
			return `${sample.label}=${sample.path ?? "unknown"} available=${avail} (${formatGib(avail)})`;
		})
		.join("; ");
	return new Error(
		`release OCI build refused: ${details} still below required headroom ${need} (${formatGib(need)}) after a safe prune already ran (${refusalPruneDetail(outcome)}). Remediation: free disk on this runner or run the release OCI job on a runner with enough headroom; do not continue the build.`,
	);
}

function lowSamplesIncludeDockerRoot(samples: readonly DiskSample[]): boolean {
	return samples.some((sample) => sample.label === "dockerRoot");
}

export type ReleaseOciDiskGuardOptions = Readonly<{
	requiredImageRefs?: readonly string[];
	toolchainImageRefs?: readonly string[];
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
		`release-oci-disk-guard: headroom low ${lowBefore.map((sample) => sample.label).join(",")}; pruning dangling images, then stale hobo-ci-deps and hobo-ci-worker images if the docker data root stays short (builder cache and unused volumes left intact so candidate tags and other jobs' volumes on the shared daemon can survive)`,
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
	if (!lowSamplesIncludeDockerRoot(lowAfter)) {
		const skipped: ToolchainStageOutcome =
			afterDocker.availableBytes === undefined
				? { kind: "root-unavailable" }
				: { kind: "skipped-headroom" };
		const reason =
			skipped.kind === "root-unavailable"
				? "docker data root sample unavailable"
				: "docker data root has headroom";
		io.log(
			`release-oci-disk-guard: ${reason}; leaving stale hobo-ci-deps and hobo-ci-worker tags in place`,
		);
		throw refusalError(lowAfter, headroomBytes, skipped);
	}
	const toolchainOutcome = pruneStaleCiToolchainImages(io, env, cwd, [
		...refs,
		...(options.toolchainImageRefs ?? []),
	]);
	const afterToolchainDocker = takeSample(io, "dockerRoot", dockerRootPath);
	const afterToolchainWorkspace = takeSample(io, "workspace", writePath);
	logDf(
		io,
		"after-toolchain",
		afterToolchainDocker,
		afterToolchainWorkspace,
		headroomBytes,
	);
	requireImages(io, refs, "after the stale toolchain prune");
	const afterToolchain = [afterToolchainDocker, afterToolchainWorkspace];
	const stillLow = unionLowSamples(
		lowAfterPrune(
			[beforeDocker, beforeWorkspace],
			afterToolchain,
			headroomBytes,
		),
		lowAfterPrune([afterDocker, afterWorkspace], afterToolchain, headroomBytes),
	);
	if (stillLow.length === 0) {
		io.log("release-oci-disk-guard: headroom recovered");
		return;
	}
	throw refusalError(stillLow, headroomBytes, toolchainOutcome);
}
