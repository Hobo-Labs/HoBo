import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	VercelApiError,
	type VercelClient,
	VercelProductionDeploymentMissingError,
	type VercelProjectDeployment,
	VercelPromotionUnconfirmedError,
	VercelTransportError,
} from "@hobo/cloud-vercel/deployment-client";
import { isJsonNumber, isJsonObject, parseJsonObject } from "./json.js";
import { withLocalStateLockQueued } from "./local-state-lock.js";
import {
	prepareVercelBuild,
	type VercelBuildCheckout,
} from "./vercel-build-checkout.js";

export const VERCEL_PREBUILT_META = Object.freeze({
	build: "hoboBuild",
	sha: "hoboSha",
} as const);

export const VERCEL_PREBUILT_REFUSAL = Object.freeze({
	checkoutMismatch: "HOBO_CI_DEPLOY_CHECKOUT_MISMATCH",
	buildFailed: "HOBO_CI_DEPLOY_BUILD_FAILED",
	stageFailed: "HOBO_CI_DEPLOY_STAGE_FAILED",
	notStaged: "HOBO_CI_DEPLOY_NOT_STAGED",
	stagedNotReady: "HOBO_CI_DEPLOY_STAGED_NOT_READY",
	promoteFailed: "HOBO_CI_DEPLOY_PROMOTE_FAILED",
} as const);

export type VercelBuildResult = Readonly<{
	code: number;
	stdout: string;
	stderr: string;
}>;

export type VercelBuildRunner = (
	args: readonly string[],
	options: Readonly<{ cwd: string; timeoutMs: number }>,
) => Promise<VercelBuildResult>;

export type VercelPrebuiltFailure = Readonly<{
	ok: false;
	code: string;
	message: string;
}>;

export interface VercelBuildEnvironment {
	readonly [name: string]: string;
}

export type StagedBuild = Readonly<{
	ok: true;
	deployment: VercelProjectDeployment;
}>;

export type PromotedBuild = Readonly<{
	ok: true;
	deployment: VercelProjectDeployment;
	projectId: string;
	alreadyLive: boolean;
	previousDeploymentId?: string;
}>;

type PublicationGuard = () => Promise<VercelPrebuiltFailure | undefined>;

type StageInput = Readonly<{
	authorizePublication: PublicationGuard;
	run: VercelBuildRunner;
	client: VercelClient;
	project: string;
	cwd: string;
	head: string;
	buildId: string;
	sha: string;
	emit: (message: string) => void;
	checkout?: VercelBuildCheckout;
	removeOutput?: (directory: string) => void;
	bundle?: Readonly<{ file: string; text: string }>;
}>;

const CREDENTIAL_NAME =
	/(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH)/i;
const BUILD_TIMEOUT_MS = 20 * 60_000;
const DEPLOY_TIMEOUT_MS = 10 * 60_000;
const PULL_TIMEOUT_MS = 3 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
const META_VALUE = /^[A-Za-z0-9._:-]{1,200}$/;
const VERCEL_OUTPUT_DIRECTORY = ".vercel";

export function vercelBuildEnvironment(
	env: Readonly<Record<string, string | undefined>>,
	extra: VercelBuildEnvironment,
): VercelBuildEnvironment {
	const kept: [string, string][] = [];
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined || CREDENTIAL_NAME.test(name)) continue;
		if (name.startsWith("VERCEL_") || name.startsWith("ACTIONS_ID_TOKEN"))
			continue;
		kept.push([name, value]);
	}
	return Object.fromEntries([
		...kept,
		["NO_COLOR", "1"],
		["CI", "1"],
		...Object.entries(extra),
	]);
}

export function vercelBuildRunnerFrom(
	executable: string,
	env: VercelBuildEnvironment,
): VercelBuildRunner {
	return (args, options) =>
		new Promise((resolve) => {
			execFile(
				executable,
				[...args],
				{
					cwd: options.cwd,
					env,
					timeout: options.timeoutMs,
					maxBuffer: 32 * 1024 * 1024,
					encoding: "utf8",
				},
				(error, stdout, stderr) => {
					const code =
						error === null ? 0 : isJsonNumber(error.code) ? error.code : 1;
					resolve({ code, stdout: String(stdout), stderr: String(stderr) });
				},
			);
		});
}

export function repositoryRoot(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (;;) {
		if (existsSync(path.join(dir, ".git"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function checkoutHeadOf(repoRoot: string): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["rev-parse", "HEAD"],
			{ cwd: repoRoot, timeout: 30_000, encoding: "utf8" },
			(error, stdout) => resolve(error === null ? String(stdout).trim() : ""),
		);
	});
}

function lastLines(text: string, lines = 12): string {
	return text.trim().split("\n").slice(-lines).join("\n");
}

function removeDirectory(directory: string): void {
	rmSync(directory, { recursive: true, force: true });
}

export async function stageVercelBuild(
	input: StageInput,
): Promise<StagedBuild | VercelPrebuiltFailure> {
	const sha = input.sha.toLowerCase();
	if (!SHA.test(sha) || input.head.trim().toLowerCase() !== sha)
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.checkoutMismatch,
			message: `The checkout at ${input.cwd} is at ${input.head.trim() || "no commit"}, not the build's commit ${input.sha}: HoBo builds only the commit the build pins. Check out ${input.sha} and run again.`,
		};
	if (!META_VALUE.test(input.buildId))
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
			message: `Build id ${input.buildId} cannot be carried as Vercel deployment meta.`,
		};
	return withLocalStateLockQueued(
		stageLockPath(input.cwd),
		() => stageIsolated(input, sha),
		{ timeoutMs: PULL_TIMEOUT_MS + BUILD_TIMEOUT_MS + DEPLOY_TIMEOUT_MS },
	);
}

function stageLockPath(cwd: string): string {
	const checkout = createHash("sha256")
		.update(existsSync(cwd) ? realpathSync(cwd) : path.resolve(cwd))
		.digest("hex")
		.slice(0, 16);
	return path.join(tmpdir(), `hobo-vercel-stage-${checkout}.sqlite`);
}

async function stageIsolated(
	input: StageInput,
	sha: string,
): Promise<StagedBuild | VercelPrebuiltFailure> {
	const mismatch = {
		ok: false,
		code: VERCEL_PREBUILT_REFUSAL.checkoutMismatch,
		message:
			"Could not verify the pinned build checkout. Check the local commit and initialize its pinned submodules before retrying. Nothing was uploaded.",
	} as const;
	let checkout: Awaited<ReturnType<VercelBuildCheckout>>;
	try {
		checkout = await (input.checkout ?? prepareVercelBuild)(input.cwd, sha);
	} catch {
		return mismatch;
	}
	const { cwd, unchanged, close } = checkout;
	try {
		let bundle: StageInput["bundle"];
		if (input.bundle) {
			const relative = path.relative(input.cwd, input.bundle.file);
			if (
				!relative ||
				path.isAbsolute(relative) ||
				relative.split(path.sep).includes("..")
			)
				return mismatch;
			const file = path.join(cwd, relative);
			const dir = path.dirname(file);
			if (!existsSync(dir) || realpathSync(dir) !== dir || existsSync(file))
				return mismatch;
			bundle = { file, text: input.bundle.text };
		}
		return await stageLocked(
			{
				...input,
				cwd,
				...(bundle ? { bundle } : undefined),
				authorizePublication: async () => {
					try {
						if (!(await unchanged())) return mismatch;
					} catch {
						return mismatch;
					}
					return input.authorizePublication();
				},
			},
			sha,
		);
	} finally {
		try {
			await close();
		} catch {
			input.emit(
				"Temporary Vercel checkout cleanup failed. Remove the private build directory after verifying the deployment result.",
			);
		}
	}
}

async function stageLocked(
	input: StageInput,
	sha: string,
): Promise<StagedBuild | VercelPrebuiltFailure> {
	const output = path.join(input.cwd, VERCEL_OUTPUT_DIRECTORY);
	const removeOutput = input.removeOutput ?? removeDirectory;
	const manifest =
		input.bundle &&
		path.join(
			path.dirname(input.bundle.file),
			"..",
			VERCEL_OUTPUT_DIRECTORY,
			"node",
			"package-manifest.json",
		);
	const generated = manifest && !existsSync(manifest) ? manifest : undefined;
	removeOutput(output);
	try {
		if (input.bundle !== undefined)
			writeFileSync(input.bundle.file, input.bundle.text, {
				mode: 0o600,
				flag: "wx",
			});
		return await buildAndUpload(input, sha);
	} finally {
		try {
			if (input.bundle !== undefined)
				rmSync(input.bundle.file, { force: true });
			removeOutput(output);
			if (
				generated &&
				existsSync(generated) &&
				realpathSync(generated) === generated
			)
				rmSync(generated, { force: true });
		} catch {
			input.emit(
				"Vercel output cleanup failed. HoBo will remove the temporary checkout.",
			);
		}
	}
}

function hasPackagedBindings(
	cwd: string,
	bundle: NonNullable<StageInput["bundle"]>,
): boolean {
	try {
		const project = path.dirname(path.dirname(bundle.file));
		const relative = path.relative(cwd, bundle.file);
		if (path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
			return false;
		const { functions } = parseJsonObject(
			readFileSync(path.join(project, "vercel.json"), "utf8"),
		);
		if (!isJsonObject(functions)) return false;
		const entries = Object.keys(functions);
		const output = path.join(
			realpathSync(cwd),
			VERCEL_OUTPUT_DIRECTORY,
			"output",
			"functions",
		);
		return (
			entries.length > 0 &&
			readdirSync(path.join(output, "api")).filter((name) =>
				name.endsWith(".func"),
			).length === entries.length &&
			entries.every((entry) => {
				if (!/^api\/[a-zA-Z0-9_-]+\.ts$/u.test(entry)) return false;
				const file = path.join(output, `${entry.slice(0, -3)}.func`, relative);
				return (
					realpathSync(file) === file &&
					readFileSync(file, "utf8") === bundle.text
				);
			})
		);
	} catch {
		return false;
	}
}

async function buildAndUpload(
	input: StageInput,
	sha: string,
): Promise<StagedBuild | VercelPrebuiltFailure> {
	const steps: readonly (readonly [string, readonly string[], number])[] = [
		[
			"pull the project's production settings",
			["pull", "--yes", "--environment=production"],
			PULL_TIMEOUT_MS,
		],
		[
			"build for production",
			["build", "--prod", ...(input.bundle ? ["--standalone"] : []), "--yes"],
			BUILD_TIMEOUT_MS,
		],
		[
			"upload the build as a staged production deployment",
			[
				"deploy",
				"--prebuilt",
				"--prod",
				"--skip-domain",
				"--yes",
				"--env",
				`HOBO_CI_SOURCE_SHA=${sha}`,
				"--meta",
				`${VERCEL_PREBUILT_META.build}=${input.buildId}`,
				"--meta",
				`${VERCEL_PREBUILT_META.sha}=${sha}`,
			],
			DEPLOY_TIMEOUT_MS,
		],
	];
	let uploaded: string | undefined;
	for (const [what, args, timeoutMs] of steps) {
		if (args[0] === "deploy") {
			if (input.bundle && !hasPackagedBindings(input.cwd, input.bundle))
				return {
					ok: false,
					code: VERCEL_PREBUILT_REFUSAL.buildFailed,
					message:
						"The prebuilt relay does not contain the approved runtime binding in every function. Check vercel.json and rebuild. Nothing was uploaded.",
				};
			const denied = await input.authorizePublication();
			if (denied) return denied;
		}
		input.emit(`vercel ${args[0]}: ${what}`);
		const result = await input.run(args, { cwd: input.cwd, timeoutMs });
		if (args[0] === "deploy") uploaded = result.stdout.trim();
		if (result.code !== 0)
			return {
				ok: false,
				code:
					args[0] === "deploy"
						? VERCEL_PREBUILT_REFUSAL.stageFailed
						: VERCEL_PREBUILT_REFUSAL.buildFailed,
				message: `vercel ${args[0]} failed (exit ${result.code}) trying to ${what}:\n${lastLines(result.stderr || result.stdout)}`,
			};
	}
	if (!uploaded)
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
			message:
				"vercel deploy reported success but printed no deployment URL, so the staged build cannot be identified.",
		};
	const staged = await findUploadedBuild(input.client, input.project, uploaded);
	if (staged === undefined)
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
			message: `vercel deploy reported ${uploaded}, but project ${input.project} lists no production build at that URL.`,
		};
	if (
		staged.target !== "production" ||
		staged.meta[VERCEL_PREBUILT_META.build] !== input.buildId ||
		staged.meta[VERCEL_PREBUILT_META.sha] !== sha
	)
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stageFailed,
			message:
				"The staged relay build does not match the Vercel upload receipt.",
		};
	return { ok: true, deployment: staged };
}

async function findUploadedBuild(
	client: VercelClient,
	project: string,
	url: string,
): Promise<VercelProjectDeployment | undefined> {
	const builds = await client.listProjectDeployments({
		project,
		target: "production",
		limit: 100,
	});
	return builds.find((build) => build.url === url);
}

export async function findStagedBuild(
	client: VercelClient,
	project: string,
	buildId: string,
): Promise<VercelProjectDeployment | undefined> {
	const builds = await client.listProjectDeployments({
		project,
		target: "production",
		limit: 100,
	});
	let newest: VercelProjectDeployment | undefined;
	for (const build of builds) {
		if (build.meta[VERCEL_PREBUILT_META.build] !== buildId) continue;
		if (
			newest === undefined ||
			(build.createdAt ?? 0) > (newest.createdAt ?? 0)
		)
			newest = build;
	}
	return newest;
}

export async function promoteStagedBuild(
	input: Readonly<{
		authorizePublication: PublicationGuard;
		authorize?: (
			projectId: string,
			deployment: VercelProjectDeployment,
		) => Promise<void>;
		client: VercelClient;
		project: string;
		buildId: string;
		sha: string;
		emit: (message: string) => void;
	}>,
): Promise<PromotedBuild | VercelPrebuiltFailure> {
	const read = await input.client.readProject(input.project);
	const staged = await findStagedBuild(input.client, read.id, input.buildId);
	if (staged === undefined)
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.notStaged,
			message: `Project ${input.project} has no build staged for build ${input.buildId}: production promotes only the build its staging node uploaded and verified. Run hobo ci deploy --target preview for ${input.sha} first.`,
		};
	const stagedSha = staged.meta[VERCEL_PREBUILT_META.sha];
	if (stagedSha !== input.sha.toLowerCase())
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.notStaged,
			message: `The build staged for build ${input.buildId} (${staged.id}) names commit ${stagedSha ?? "none"}, not ${input.sha}: it is not promoted.`,
		};
	if (staged.readyState !== "READY")
		return {
			ok: false,
			code: VERCEL_PREBUILT_REFUSAL.stagedNotReady,
			message: `The build staged for build ${input.buildId} (${staged.id}) is ${staged.readyState ?? "of unknown state"}, not READY: only a ready build is promoted.`,
		};
	await input.authorize?.(read.id, staged);
	const denied = await input.authorizePublication();
	if (denied) return denied;
	const previous = read.productionDeploymentId;
	if (previous === staged.id) {
		input.emit(`production already serves ${staged.id}; nothing to promote`);
		return {
			ok: true,
			deployment: staged,
			projectId: read.id,
			alreadyLive: true,
		};
	}
	input.emit(
		`promoting ${staged.id} (${staged.url}) to production${previous !== undefined ? `, replacing ${previous}` : ""}`,
	);
	try {
		await input.client.promoteDeployment(read.id, staged.id);
	} catch (error) {
		const reason = error instanceof Error ? error.message : "unknown error";
		if (
			!(error instanceof VercelApiError) &&
			!(error instanceof VercelTransportError) &&
			!(error instanceof VercelProductionDeploymentMissingError) &&
			!(error instanceof VercelPromotionUnconfirmedError)
		)
			return {
				ok: false,
				code: VERCEL_PREBUILT_REFUSAL.promoteFailed,
				message: `Vercel refused to promote ${staged.id}: ${reason}`,
			};
		let observed: string | undefined;
		let unreadable = false;
		try {
			observed = (await input.client.readProject(read.id))
				.productionDeploymentId;
		} catch {
			unreadable = true;
		}
		if (!unreadable && observed !== undefined && observed !== staged.id)
			return {
				ok: false,
				code: VERCEL_PREBUILT_REFUSAL.promoteFailed,
				message: `Vercel refused to promote ${staged.id}: ${reason}`,
			};
		input.emit(
			`the promotion of ${staged.id} is unconfirmed (${reason}); verifying production as possibly promoted`,
		);
	}
	return {
		ok: true,
		deployment: staged,
		projectId: read.id,
		alreadyLive: false,
		...(previous !== undefined
			? { previousDeploymentId: previous }
			: undefined),
	};
}

export async function servesProduction(
	client: VercelClient,
	project: string,
	deploymentId: string,
): Promise<boolean> {
	return (
		(await client.readProject(project)).productionDeploymentId === deploymentId
	);
}
