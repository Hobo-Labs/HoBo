import { lstatSync } from "node:fs";
import { join } from "node:path";
import { defaultContextFactory } from "@hobo/cli-shell";
import { deploymentIdFor } from "@hobo/commands";
import type { parseArgv } from "@hobo/commands/argv";
import { collectStream } from "@hobo/control-plane";
import { prepareHoboHome } from "@hobo/core/hobo-home";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { resolveBrokerTarget } from "./broker-target.js";
import { standingServer } from "./dedicated-server-command.js";
import { createDeploymentRecords } from "./deployment-records.js";
import { deploymentRecordSources } from "./deployment-records-adapter.js";
import { defaultHoboHome, isDefaultHome } from "./hobo-home.js";
import { loadHoboProfile, profilePath } from "./hobo-profile.js";
import { readContainerApproval } from "./local-container-plan.js";
import { readContainerHome } from "./local-deployment.js";
import { LOCAL_TRIAL_ITEM, readLocalTrial } from "./local-trial.js";
import { readOfferJournal } from "./offer-journal.js";
import { projectSignedOut } from "./project-ownership.js";

export interface ApprovedContainerRun {
	readonly approvedContainers: `sha256:${string}`;
}

const REMOTE_TARGET_VARIABLES = [
	"CLOUDFLARE_ACCOUNT_ID",
	"CLOUDFLARE_API_TOKEN",
	"HOBO_BROKER",
	"HOBO_BROKER_URI",
	"HOBO_CAMP",
	"HOBO_PULUMI_LIVE",
	"VERCEL_TOKEN",
] as const;

const LOCAL_FLAGS: ReadonlySet<string> = new Set([
	"cwd",
	"delete",
	"home",
	"json",
	"quiet",
	"subcommandOptions",
	"verbose",
	"whatIf",
]);

type Request = NonNullable<ReturnType<typeof parseArgv>>;

function selectsRemoteTarget(
	{ flags }: Request,
	env: NodeJS.ProcessEnv,
	hoboHome: string,
) {
	const unreadableProfile =
		lstatSync(profilePath(hoboHome), { throwIfNoEntry: false }) !== undefined &&
		loadHoboProfile(hoboHome) === null;
	return (
		REMOTE_TARGET_VARIABLES.some((name) => env[name]) ||
		Object.entries(flags).some(
			([name, value]) =>
				!LOCAL_FLAGS.has(name) && value !== null && value !== false,
		) ||
		unreadableProfile ||
		resolveBrokerTarget({ flags, env, hoboHome }).kind !== "local"
	);
}

function isTrialClaim(args: readonly string[], flags: Request["flags"]) {
	const [action, item, ...rest] = args;
	return (
		(action === "finalize" || action === "status") &&
		item === LOCAL_TRIAL_ITEM &&
		rest.length === 0 &&
		Object.keys(flags.subcommandOptions ?? {}).length === 0
	);
}

export async function claimsLocalTrial(
	{ verb, args, flags, cwd }: Request,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	if (verb !== "claim" || !isTrialClaim(args, flags)) return false;
	try {
		const { projectDir } = await defaultContextFactory({
			cwd,
			env,
			flags,
			verb,
			args,
			requiresProject: true,
		});
		return (
			projectDir !== null &&
			projectDir !== undefined &&
			(await readLocalTrial(undefined, projectDir, Date.now(), env)) !==
				undefined
		);
	} catch {
		return false;
	}
}

async function savedDeployments(projectDir: string, env: NodeJS.ProcessEnv) {
	const store = createRuntimeLocalEventStore({
		dataDir: join(prepareHoboHome(env), "runtime"),
	});
	const deploymentId = deploymentIdFor(projectDir);
	try {
		const history = await collectStream(store, `deployment:${deploymentId}`);
		const { records, unreadable } = await createDeploymentRecords({
			...deploymentRecordSources({ store, env }),
			promotions: async () => [],
		}).read(projectDir, deploymentId);
		return { records, unclear: history.length > 0 || unreadable.length > 0 };
	} finally {
		store.close();
	}
}

async function usesServer(
	projectDir: string,
	home: string | null | undefined,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	if (await standingServer(env, projectDir)) return true;
	const homes = new Set([home || defaultHoboHome(env), defaultHoboHome(env)]);
	const journals = await Promise.all(
		[...homes].map((entry) => readOfferJournal({ home: entry, projectDir })),
	);
	return journals.some(
		({ decision }) =>
			decision?.kind === "accepted" &&
			decision.offer.placements.some(({ server }) => server),
	);
}

export async function approvedContainerRun(
	request: Request,
	env: NodeJS.ProcessEnv,
): Promise<ApprovedContainerRun | undefined> {
	const { verb, flags, args, cwd } = request;
	const keeping = verb === "claim" && isTrialClaim(args, flags);
	if (verb !== "up" && verb !== "down" && !keeping) return undefined;
	try {
		const { projectDir } = await defaultContextFactory({
			cwd,
			env,
			flags,
			verb,
			args,
			requiresProject: true,
		});
		if (!projectDir) return undefined;
		if (!keeping && !(await projectSignedOut(projectDir))) return undefined;
		const { records, unclear } = await savedDeployments(projectDir, env);
		if (unclear) return undefined;
		if (!keeping && (await usesServer(projectDir, flags.home, env)))
			return undefined;
		let deployedHome: string | undefined;
		for (const record of records) {
			if (record.mode !== "local" || record.receipt.componentHost !== "oci")
				return undefined;
			deployedHome = record.receipt.hoboHome;
		}
		const hoboHome =
			(verb === "down"
				? deployedHome || (await readContainerHome(projectDir))
				: flags.home) || defaultHoboHome(env);
		if (selectsRemoteTarget(request, env, hoboHome)) return undefined;
		const { digest } = await readContainerApproval(projectDir, hoboHome);
		if (
			keeping &&
			!(isDefaultHome(hoboHome, env) && (await claimsLocalTrial(request, env)))
		)
			return undefined;
		return { approvedContainers: digest };
	} catch {
		return undefined;
	}
}
