import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deploymentIdFor, loadBindleDefinition } from "@hobo/commands";
import {
	type ApplicationObservation,
	type ApplicationStatus,
	applicationStatus,
} from "@hobo/management/operations";
import {
	type ApplicationObserver,
	type OperationsMount,
	operationSession,
} from "@hobo/ui-control-api";
import {
	type DeploymentFact,
	type DeploymentOperation,
	policyPack,
	resourceCommands,
} from "@hobo-labs/platform-sdk/operators";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { createDeploymentRecords } from "./deployment-records.js";
import { deploymentRecordSources } from "./deployment-records-adapter.js";
import { isJsonObject, isJsonString, parseJsonObject } from "./json.js";
import {
	dockerCommand,
	localContainerControl,
	refuseProjectDrift,
} from "./local-container-engine.js";
import { localContainerOperations } from "./local-container-operations.js";
import {
	containerProjectIdentity,
	loadContainerPlan,
	readContainerApproval,
} from "./local-container-plan.js";
import { clearSetupRecord } from "./local-container-setup.js";
import {
	hasContainerApproval,
	withContainerLifecycle,
} from "./local-containers.js";
import {
	isLocalDeploymentFingerprint,
	localDeploymentSnapshotDirectory,
} from "./local-deployment-fingerprint.js";
import {
	type DeployLocally,
	deployWithUp,
	type LocalInstallation,
	openLocalInstallation,
} from "./local-installation.js";
import { type LocalTrialReader, stopTrialContainers } from "./local-trial.js";
import { startWithinTrial } from "./local-trial-end.js";
import { localDeploymentHidden } from "./project-ownership.js";

type Scope = ApplicationObservation["scope"];
type LocalObserver = (input: {
	readonly scope: Scope;
	readonly project: string;
	readonly confirmedByOwner: boolean;
	readonly dataPath?: string;
	readonly hoboHome: string;
}) => ApplicationObserver;
type Fact = Readonly<{ fact: DeploymentFact; evidence: string }>;

const owner = { kind: "user", id: "owner" } as const;
const invitationMs = 600_000;
const anchorMs = 30_000;
const settleMs = 5_000;
const confirmed = "application.ReplyConfirmed";
const conditions = {
	"disk-full": "volume-full",
	"tls-failed": "certificate-expired",
	"service-unhealthy": "health-failed",
	"install-failed": "health-failed",
} as const;

export function conditionOf({
	faults,
	state,
}: Pick<ApplicationStatus, "faults" | "state">): DeploymentFact["condition"] {
	if (state === "stopped") return "stopped";
	for (const { reason } of faults)
		if (reason !== "unexpected-response") return conditions[reason];
	return state === "running" ||
		state === "ready-for-sign-in" ||
		state === "model-needed"
		? "healthy"
		: "unknown";
}

export function ownerSignIn(ownerPresent: boolean, now = Date.now) {
	const issue = () => randomBytes(32).toString("base64url");
	const digest = (value: string) => createHash("sha256").update(value).digest();
	const same = (left: string, right: string) =>
		timingSafeEqual(digest(left), digest(right));
	const session = issue();
	const expiresAt = now() + invitationMs;
	let code = ownerPresent ? issue() : undefined;
	return {
		invitation: (port: number) =>
			code
				? `Sign in within 10 minutes to see this deployment. The link works once: http://127.0.0.1:${port}/operations/sign-in#${code}`
				: "Run `hobo serve control` in your own terminal to get a sign-in link for this deployment.",
		async redeem(given: string) {
			if (!code || now() >= expiresAt || !same(given, code)) return undefined;
			code = undefined;
			return session;
		},
		accepts: (given: string | undefined) =>
			given !== undefined && same(given, session),
	};
}

async function deployedDrift(
	projectDir: string,
	hoboHome: string,
	store: ReturnType<typeof createRuntimeLocalEventStore>,
	run = dockerCommand,
) {
	const { records } = await createDeploymentRecords({
		...deploymentRecordSources({ store }),
		promotions: async () => [],
	}).read(projectDir, deploymentIdFor(projectDir));
	const deployed = records.find((record) => record.mode === "local")?.receipt;
	const snapshot =
		deployed && isLocalDeploymentFingerprint(deployed.contentFingerprint)
			? localDeploymentSnapshotDirectory(
					projectDir,
					deployed.contentFingerprint,
				)
			: undefined;
	const definition = snapshot && (await loadBindleDefinition(snapshot));
	if (!definition)
		throw new Error("No local deployment is recorded. Run `hobo up`.");
	const plan = await loadContainerPlan(
		projectDir,
		hoboHome,
		snapshot,
		definition,
	);
	await refuseProjectDrift(plan, snapshot, run);
}

async function applicationOf(projectDir: string, approved: boolean) {
	const manifest = join(projectDir, "package.json");
	if (!existsSync(manifest)) return undefined;
	const { exports } = parseJsonObject(await readFile(manifest, "utf8"));
	const target = isJsonObject(exports) ? exports["./application"] : undefined;
	if (target === undefined) return undefined;
	const entry = isJsonObject(target)
		? (target.import ?? target.default)
		: target;
	if (!isJsonString(entry)) {
		if (!approved) return undefined;
		throw new Error(
			"Export ./application as a path, or with an import or default path.",
		);
	}
	const module: {
		localObserver?: LocalObserver;
		localInstallation?: LocalInstallation;
	} = await import(pathToFileURL(join(projectDir, entry)).href);
	const { localInstallation, localObserver } = module;
	if (!approved && !localInstallation) return undefined;
	if (
		localInstallation &&
		![localInstallation.name, ...localInstallation.terms].every((line) =>
			/^[^\p{Cc}]{1,1000}$/u.test(line),
		)
	)
		throw new Error(
			`${entry} needs a localInstallation name and terms of 1 to 1000 characters without line breaks.`,
		);
	if (!localObserver)
		throw new Error(`${entry} does not export localObserver.`);
	return { localInstallation, localObserver };
}

export async function openLocalApplication(
	input: {
		readonly projectDir: string;
		readonly hoboHome: string;
		readonly ownerPresent: boolean;
		readonly report?: (line: string) => void;
		readonly trialOf?: LocalTrialReader | undefined;
	},
	run = dockerCommand,
	refuseDrift = deployedDrift,
	deploy: DeployLocally = deployWithUp(),
) {
	const hoboHome = resolve(input.hoboHome);
	if (!existsSync(input.projectDir)) return undefined;
	const projectDir = await realpath(input.projectDir);
	const { id, projectName } = containerProjectIdentity(projectDir);
	const approved = hasContainerApproval(hoboHome, id);
	const installable =
		process.platform === "linux" &&
		input.ownerPresent &&
		existsSync(join(projectDir, "local.compose.json"));
	if (!approved && !installable) return undefined;
	if (await localDeploymentHidden(projectDir)) return undefined;
	const application = await applicationOf(projectDir, approved);
	if (!application) return undefined;
	const { localInstallation, localObserver: createObserver } = application;
	const definition = await loadBindleDefinition(projectDir);
	if (!definition) return undefined;

	const scope: Scope = {
		tenant: "local",
		project: definition.name,
		environment: "local",
		resource: projectName,
	};
	const records = join(hoboHome, "local-containers");
	await mkdir(records, { recursive: true, mode: 0o700 });
	const store = createRuntimeLocalEventStore({
		dataDir: join(records, `${id}.operations`),
	});
	const installer =
		localInstallation &&
		openLocalInstallation({
			id,
			projectName,
			projectDir,
			hoboHome,
			installation: localInstallation,
			store,
			deploy,
			run,
			trialOf: input.trialOf,
			report: input.report,
		});
	const confirmations = `application-confirmation:${projectName}`;
	const control = async () =>
		localContainerControl(
			await readContainerApproval(projectDir, hoboHome),
			run,
		);

	async function confirmedRevision() {
		let revision: string | undefined;
		for await (const { data, type } of store.read(confirmations))
			if (
				type === confirmed &&
				isJsonObject(data) &&
				isJsonString(data.revision)
			)
				revision = data.revision;
		return revision;
	}
	async function observe(signal: AbortSignal) {
		const [revision, dataPath] = await Promise.all([
			confirmedRevision(),
			run(["info", "--format", "{{.DockerRootDir}}"]).catch(() => undefined),
		]);
		const look = (confirmedByOwner: boolean) =>
			createObserver({
				scope,
				project: projectName,
				confirmedByOwner,
				hoboHome,
				...(dataPath && { dataPath }),
			});
		signal.throwIfAborted();
		const within = (observer: ApplicationObserver) =>
			Promise.race([
				observer.observe(signal),
				once(signal, "abort").then(() => Promise.reject(signal.reason)),
			]);
		const seen = await within(look(revision !== undefined));
		return revision === undefined || seen.revision === revision
			? seen
			: within(look(false));
	}

	const offered: string[] = [];
	let held: Fact | undefined;
	let lastReadMs = 0;
	let planned = { approved: false, untilMs: 0 };
	async function currentFact(
		intent: "read" | "propose" | "change",
	): Promise<DeploymentFact> {
		const [seen, members] = await Promise.all([
			observe(AbortSignal.timeout(10_000)),
			control()
				.then((containers) => containers.members())
				.catch(() => undefined),
		]);
		const now = Date.now();
		const condition = conditionOf(applicationStatus(seen, now));
		const restartable =
			condition === "healthy" || condition === "health-failed";
		offered.splice(
			0,
			offered.length,
			...(members?.length ? Object.keys(effects) : []).filter(
				(change) => change !== "restart" || restartable,
			),
		);
		const evidence = JSON.stringify([condition, seen.revision, members]);
		const expired =
			held !== undefined &&
			now - held.fact.observedAtMs > anchorMs &&
			(intent === "propose"
				? !planned.approved || now >= planned.untilMs
				: intent === "read" &&
					now >= planned.untilMs &&
					now - lastReadMs > settleMs);
		if (intent === "read") lastReadMs = now;
		if (held?.evidence !== evidence || expired)
			held = {
				evidence,
				fact: {
					condition,
					revision: seen.revision,
					rollbackRef: seen.revision,
					evidenceRef: seen.evidenceRef,
					observedAtMs: seen.observedAtMs,
				},
			};
		return held.fact;
	}

	const effect = (
		change: "pause" | "restart" | "resume" | "retry",
		reached: (
			member: {
				status: string;
				health?: string | undefined;
				startedAt?: string | undefined;
			},
			before: DeploymentFact,
		) => boolean,
	) => ({
		maximumCostMicros: async () => 0,
		execute: ({ before, request }: DeploymentOperation) =>
			withContainerLifecycle(hoboHome, id, async () => {
				const { evidenceRef } = await currentFact("change");
				if (
					evidenceRef !== before.evidenceRef ||
					Date.now() >= request.expiresAtMs
				)
					throw new Error("The deployment changed or the plan expired.");
				const containers = await control();
				if (change === "pause") return containers.pause();
				const changed = await startWithinTrial({
					start: async (signal) => {
						await refuseDrift(projectDir, hoboHome, store, run);
						await containers[change](signal);
					},
					read: async () => input.trialOf?.(projectDir),
					stop: (trialId) => stopTrialContainers(projectDir, trialId, run),
				});
				await clearSetupRecord(hoboHome, id);
				return changed;
			}).catch((error: Error) => {
				input.report?.(
					`hobo serve control: the ${change} did not finish. ${error.message}`,
				);
				throw error;
			}),
		async verify({ before }: DeploymentOperation) {
			const { approval } = await readContainerApproval(projectDir, hoboHome);
			const members = await (await control()).members();
			return (
				members.length === Object.keys(approval.images).length &&
				members.every((member) => reached(member, before))
			);
		},
	});
	const healthy = ({
		health,
		status,
	}: {
		status: string;
		health?: string | undefined;
	}) => status === "running" && health === "healthy";
	const effects = {
		pause: effect("pause", ({ status }) => status === "exited"),
		restart: effect(
			"restart",
			(member, { observedAtMs }) =>
				healthy(member) && Date.parse(member.startedAt ?? "") > observedAtMs,
		),
		resume: effect("resume", healthy),
		retry: effect("retry", healthy),
	};
	const {
		close,
		history,
		observe: watched,
		support,
	} = localContainerOperations({
		store,
		scope,
		observe,
		report: input.report,
		...(installer && {
			deployed: async () => (await installer.progress()).state === "installed",
		}),
	});
	const signIn = ownerSignIn(input.ownerPresent);
	const commands = (intent: Parameters<typeof currentFact>[0]) =>
		resourceCommands({
			scope,
			tenant: scope.tenant,
			ownerId: owner.id,
			actor: owner,
			store,
			now: () => new Date().toISOString(),
			policyPack: policyPack("local-owner", {}, []),
			observe: () => currentFact(intent),
			effects,
		});
	const reads = commands("read");
	const proposals = commands("propose");
	const changes = commands("change");
	const handler = Object.assign(
		async (body: Parameters<typeof reads>[0]) => {
			const intent = isJsonObject(body) ? body.intent : undefined;
			if (intent === "status" || intent === "diagnose") return reads(body);
			const result = await (intent === "propose" ? proposals : changes)(body);
			if (result.status === "proposed" || result.status === "approved")
				planned = {
					approved: result.status === "approved",
					untilMs: result.approval.plan.request.expiresAtMs,
				};
			else if (intent === "execute" || intent === "cancel")
				planned = { approved: false, untilMs: 0 };
			return result;
		},
		{
			actions: offered,
			...(installer && { installer }),
			application: {
				clock: { now: () => new Date().toISOString() },
				observe: watched,
				history,
				support,
				async confirm(revision: string) {
					const seen = await observe(AbortSignal.timeout(10_000));
					const status = applicationStatus(seen, Date.now());
					if (seen.revision !== revision || conditionOf(status) !== "healthy")
						return false;
					let seq = 0;
					for await (const event of store.read(confirmations)) seq = event.seq;
					await store.append(
						confirmations,
						[{ type: confirmed, data: { revision } }],
						{ expectedSeq: seq, actor: owner, tenant: scope.tenant },
					);
					return true;
				},
			},
		},
	);
	const operations: OperationsMount = {
		redeem: signIn.redeem,
		resolve: async (req) =>
			signIn.accepts(operationSession(req)) &&
			!(await localDeploymentHidden(projectDir))
				? handler
				: undefined,
	};
	return {
		operations,
		invitation: signIn.invitation,
		close: () =>
			Promise.all([installer?.close(), close()]).finally(() => store.close()),
	};
}
