import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fromJson } from "@bufbuild/protobuf";
import {
	type CommandModule,
	type CommandResult,
	deploymentIdFor,
	type YardRuntime,
} from "@hobo/commands";
import { parseArgv } from "@hobo/commands/argv";
import type {
	ApplicationInstallation,
	ApplicationInstaller,
} from "@hobo/ui-control-api";
import type { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import {
	type LocalInstallationEvent,
	LocalInstallationEventSchema,
} from "./_generated/composition_pb.js";
import { parseLocalInstallationEvent } from "./_generated/cue/hobo/parse.js";
import { createBrokerAwareUpCommand } from "./broker-up-command.js";
import { createDeploymentRecords } from "./deployment-records.js";
import { deploymentRecordSources } from "./deployment-records-adapter.js";
import { cloneAsJson, isJsonObject } from "./json.js";
import { approvedContainerRun } from "./local-container-admission.js";
import {
	type dockerCommand,
	hasProjectContainers,
} from "./local-container-engine.js";
import { readContainerApproval } from "./local-container-plan.js";
import { hasRunningWorker, startLocalDeployment } from "./local-deployment.js";
import { lastRemoval } from "./local-removal.js";
import type { LocalStartPhase } from "./local-start-phase.js";
import {
	acquireLocalStateLock,
	LocalStateLockBusyError,
} from "./local-state-lock.js";
import type { LocalTrialReader } from "./local-trial.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";

type Store = ReturnType<typeof createRuntimeLocalEventStore>;
type Approval = `sha256:${string}`;

export interface LocalInstallation {
	readonly name: string;
	readonly terms: readonly string[];
	prepare(input: {
		readonly hoboHome: string;
		readonly signal: AbortSignal;
	}): Promise<void>;
}

export type DeployLocally = (input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly approval: Approval;
	readonly onPhase: (phase: LocalStartPhase) => void;
}) => Promise<CommandResult>;

const started = "application.InstallStarted";
const advanced = "application.InstallAdvanced";
const failed = "application.InstallFailed";
const completed = "application.InstallCompleted";
const owner = { kind: "user", id: "owner" } as const;
const problemLimit = 900;
const steps = { prepare: 0, approve: 1, start: 2, check: 3 } as const;
const charges =
	"None. It runs on this computer, so HoBo reserves and bills nothing.";

const labels = (name: string) => [
	`Download and build ${name}`,
	"Check your approval and get its sign-in secrets",
	`Start ${name}`,
	"Check that it answers",
];

export function deployWithUp(
	ownerEntries?: (cwd: string) => OwnerStoreEntries,
	trialRuntime?: YardRuntime,
): DeployLocally {
	return async ({ approval, hoboHome, onPhase, projectDir }) => {
		const up: CommandModule<"up"> = createBrokerAwareUpCommand({
			persistentLocal: true,
			approvedContainers: approval,
			ownerEntries,
			...(trialRuntime && { trialRuntime }),
			startLocalDeployment: (launch, ...rest) =>
				startLocalDeployment(
					{
						...launch,
						onPhase: (phase) => {
							launch.onPhase?.(phase);
							onPhase(phase);
						},
					},
					...rest,
				),
		});
		const request = parseArgv(["up", "--cwd", projectDir, "--home", hoboHome], {
			cwd: projectDir,
		});
		const { args, flags } = request;
		const admitted = await approvedContainerRun(request, process.env);
		if (!admitted)
			return {
				ok: false,
				status: "refused",
				code: "HOBO_LOCAL_INSTALL_REFUSED",
				message:
					"This project, your HoBo profile or an environment variable selects a hosted target, so HoBo did not start a local copy.",
				remediation: [
					"Remove that selection and run `hobo serve control` again, or run `hobo up` in the terminal to deploy to the hosted target.",
				],
			};
		return up.run({
			verb: "up",
			args,
			flags,
			context: {
				cwd: projectDir,
				projectDir,
				identity: null,
				clients: { readApi: "stub", runtime: "stub" },
			},
			emitProgress: () => undefined,
		});
	};
}

function sentence(text: string) {
	const plain = text
		.replace(/^hobo up: /u, "")
		.replace(/\p{Cc}+/gu, " ")
		.trim();
	return (plain || "The install stopped without a reason.").slice(
		0,
		problemLimit,
	);
}

function needsAnotherApproval({ code, data }: CommandResult) {
	return (
		code === "HOBO_LOCAL_APPROVAL_CHANGED" ||
		(code === "HOBO_LOCAL_DESTINATION_BLOCKED" &&
			isJsonObject(data) &&
			isJsonObject(data.localContainers) &&
			data.localContainers.composeReady === true)
	);
}

class InstallationProblem extends Error {
	constructor(
		readonly step: number,
		message: string,
	) {
		super(message);
	}
}

export function openLocalInstallation(input: {
	readonly id: string;
	readonly projectName: string;
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly installation: LocalInstallation;
	readonly store: Store;
	readonly deploy: DeployLocally;
	readonly run: typeof dockerCommand;
	readonly trialOf?: LocalTrialReader | undefined;
	readonly report?: ((line: string) => void) | undefined;
}): ApplicationInstaller & { close(): Promise<void> } {
	const { hoboHome, id, installation, projectDir, projectName, store } = input;
	const { name } = installation;
	const stream = `application-installation:${projectName}`;
	const lockFile = join(
		hoboHome,
		"local-containers",
		`${id}.installation.sqlite`,
	);
	const closing = new AbortController();
	let active: Promise<void> | undefined;

	async function latest() {
		let last:
			| { type: string; atMs: number; event: LocalInstallationEvent }
			| undefined;
		let seq = 0;
		for await (const event of store.read(stream)) {
			seq = event.seq;
			last = {
				type: event.type,
				atMs: Date.parse(event.ts),
				event: fromJson(LocalInstallationEventSchema, cloneAsJson(event.data)),
			};
		}
		return { last, seq };
	}

	async function record(
		type: string,
		change: Parameters<typeof parseLocalInstallationEvent>[0],
	) {
		const { seq } = await latest();
		await store.append(
			stream,
			[{ type, data: { ...parseLocalInstallationEvent(change) } }],
			{ expectedSeq: seq, actor: owner, tenant: "local" },
		);
	}

	async function lock() {
		for (let attempt = 0; attempt < 5; attempt++)
			try {
				return acquireLocalStateLock(lockFile);
			} catch (error) {
				if (!(error instanceof LocalStateLockBusyError)) throw error;
				await delay(25);
			}
		return undefined;
	}

	async function installing() {
		if (active) return true;
		const release = await lock();
		release?.();
		return release === undefined;
	}

	async function localReceipt() {
		const { records } = await createDeploymentRecords({
			...deploymentRecordSources({ store }),
			promotions: async () => [],
		}).read(projectDir, deploymentIdFor(projectDir));
		return records.find((record) => record.mode === "local")?.receipt;
	}

	async function deployment(last: Awaited<ReturnType<typeof latest>>["last"]) {
		const receipt = await localReceipt();
		if (!receipt) return undefined;
		const running = await hasRunningWorker(projectDir).catch(() => false);
		const exists = await hasProjectContainers(projectName, input.run).catch(
			() => running,
		);
		const attempted =
			(last?.type === failed ||
				last?.type === started ||
				last?.type === advanced) &&
			last.event.deploymentId === receipt.leaseId;
		return exists && (running || !attempted) ? receipt.leaseId : undefined;
	}

	async function trialTerms() {
		const [approved, trial] = await Promise.all([
			readContainerApproval(projectDir, hoboHome).catch(() => undefined),
			input.trialOf?.(projectDir),
		]);
		const seconds = approved?.approval.trialSeconds;
		if (trial?.state === "kept") return [];
		const ends =
			trial?.state === "running" && trial.endsAt !== undefined
				? `It ends at ${new Date(trial.endsAt).toISOString()}`
				: seconds &&
					`It ends ${Math.ceil(seconds / 60)} minutes after it starts`;
		return ends
			? [
					`This is a trial. ${ends}: access stops, and HoBo then deletes its containers and all their data. To keep it, run \`hobo claim finalize trial\` first.`,
				]
			: [];
	}

	function view(
		state: ApplicationInstallation["state"],
		next: string,
		reached = 0,
	): ApplicationInstallation {
		const at = { running: "current", failed: "failed" } as const;
		return {
			name,
			state,
			terms: [...installation.terms],
			charges,
			next,
			steps: labels(name).map((label, step) => ({
				label,
				state:
					state === "installed" || step < reached
						? "done"
						: step === reached && (state === "running" || state === "failed")
							? at[state]
							: "waiting",
			})),
		};
	}

	async function status(): Promise<ApplicationInstallation> {
		const busy = await installing();
		const { last } = await latest();
		const step = last?.event.step ?? 0;
		if (busy)
			return view(
				"running",
				"The first install can take many minutes. You can reload or close this page and come back. Keep the HoBo command running.",
				last?.type === started || last?.type === advanced ? step : 0,
			);
		if (await deployment(last))
			return view("installed", `${name} is installed.`);
		if (last?.type === failed)
			return view(
				"failed",
				`${last.event.problem} Nothing was charged. Finished steps are kept.`,
				step,
			);
		if (last?.type === started || last?.type === advanced)
			return view(
				"interrupted",
				"HoBo stopped before the install finished. Nothing was charged. Continue to finish the same install.",
				step,
			);
		const deletedAt = await lastRemoval(hoboHome, id);
		return view(
			"ready",
			last && (deletedAt === undefined || last.atMs > deletedAt)
				? `${name} is not running. Install it again to start it. HoBo uses the data that is still stored.`
				: "Check what the install does, then start it. Keep the HoBo command running until it finishes.",
		);
	}

	async function progress(): Promise<ApplicationInstallation> {
		const [current, trial] = await Promise.all([status(), trialTerms()]);
		return { ...current, terms: [...installation.terms, ...trial] };
	}

	async function requireDocker(step: number) {
		await input.run(["info", "--format", "{{.ServerVersion}}"]).catch(() => {
			throw new InstallationProblem(
				step,
				"Docker is not answering on this computer. Start Docker, then try again.",
			);
		});
	}

	async function perform(prepared: boolean, before: { deploymentId?: string }) {
		let step: number = prepared ? steps.approve : steps.prepare;
		const reach = async (next: number) => {
			if (next <= step) return;
			step = next;
			await record(advanced, { ...before, step });
		};
		let written: Promise<void> = Promise.resolve();
		try {
			await requireDocker(step);
			if (!prepared)
				await installation.prepare({ hoboHome, signal: closing.signal });
			closing.signal.throwIfAborted();
			await reach(steps.approve);
			const { digest } = await readContainerApproval(projectDir, hoboHome);
			const result = await input.deploy({
				projectDir,
				hoboHome,
				approval: digest,
				onPhase: (phase) => {
					const next =
						phase === "Starting"
							? steps.start
							: phase === "Checking"
								? steps.check
								: step;
					written = written.then(() => reach(next));
					written.catch(() => undefined);
				},
			});
			await written;
			if (!result.ok)
				throw new InstallationProblem(
					needsAnotherApproval(result) ? steps.prepare : step,
					[result.message, ...(result.remediation ?? [])].join(" "),
				);
			const receipt = await localReceipt();
			if (!receipt)
				throw new InstallationProblem(
					step,
					"HoBo has no record of the deployment.",
				);
			await record(completed, {
				step: steps.check,
				deploymentId: receipt.leaseId,
			});
		} catch (error) {
			await written.catch(() => undefined);
			if (closing.signal.aborted) return;
			const problem = sentence(
				error instanceof Error ? error.message : String(error),
			);
			input.report?.(`hobo serve control: the install stopped. ${problem}`);
			await record(failed, {
				...before,
				step: error instanceof InstallationProblem ? error.step : step,
				problem,
			});
		}
	}

	async function install() {
		if (active) return progress();
		let begin = () => {};
		const begun = new Promise<void>((resolve) => {
			begin = resolve;
		});
		active = (async () => {
			const release = await lock();
			try {
				const { last } = await latest();
				if (!release || closing.signal.aborted || (await deployment(last)))
					return;
				const prepared =
					!(last && last.type !== completed && last.event.step === 0) &&
					(await readContainerApproval(projectDir, hoboHome).then(
						() => true,
						() => false,
					));
				const receipt = await localReceipt();
				const before = receipt ? { deploymentId: receipt.leaseId } : {};
				await record(started, {
					...before,
					step: prepared ? steps.approve : steps.prepare,
				});
				begin();
				await perform(prepared, before);
			} finally {
				release?.();
				active = undefined;
			}
		})();
		await Promise.race([begun, active]);
		return progress();
	}

	return {
		progress,
		install,
		async close() {
			closing.abort();
			if (!active) return;
			input.report?.(
				"hobo serve control: finishing the step that is running. Press Ctrl+C again to stop now. You can continue the install later.",
			);
			await active;
		},
	};
}
