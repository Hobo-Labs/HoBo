import { createHash } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CommandModule } from "@hobo/commands";
import { nodBuildPlan } from "@hobo/manifest-recipes";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { isJsonString } from "./json.js";
import { acquireLocalDeploymentLock } from "./local-deployment-lock.js";
import { verifyNodBoundary } from "./nod-boundary.js";
import { nodCompose } from "./nod-compose.js";
import { nodFirewall } from "./nod-firewall.js";
import {
	loadNod,
	type NodInstallation,
	newNod,
	saveNod,
} from "./nod-journal.js";
import {
	acquireNodModel,
	extractNodSource,
	fileExists,
	installNodRuntime,
	localNodRunner,
	NodError,
	type NodRunner,
	nodDependencies,
	nodImages,
	requireNodHost,
	verifyNodSource,
} from "./nod-local.js";
import { confirmNod, nodOrigin, observeNod, stopNod } from "./nod-observe.js";
import { getNodOwnerStore, nodEntryName, nodSecrets } from "./nod-state.js";

const plan = nodBuildPlan();
const usage =
	"Run hobo yard nod start --cwd <pinned Nod checkout> --model auto, status or stop. You can also specify the verified GGUF file instead of auto or omit --model to set up a provider in Nod.";
type Input = Parameters<CommandModule["run"]>[0];
export type NodOwner = (cwd: string) => Parameters<typeof getNodOwnerStore>[0];

export async function startNod(input: {
	run: NodRunner;
	dir: string;
	record: NodInstallation;
	persist: () => void;
	owner: ReturnType<NodOwner>;
	progress: Input["emitProgress"];
}) {
	const { run, dir, record, persist, owner, progress } = input;
	const { model, project } = record;
	const observed = await observeNod(run, record);
	await verifyNodBoundary(run, record, observed.services, dir);
	if (observed.existing && record.phase === "preparing")
		throw new NodError(
			"This project already has resources. Check the original Nod installation journal.",
		);
	const store = await getNodOwnerStore(owner).catch(() => {
		throw new NodError(
			"Sign in to the CD secret manager you chose for this project before starting Nod.",
		);
	});
	try {
		const secrets = await nodSecrets(
			store.entries,
			project,
			record.phase !== "preparing" || observed.existing,
		).catch(() => {
			throw new NodError(
				"Could not verify the Nod owner entry. Reconnect the original CD store or restore the entry from its history. Existing data is unchanged.",
			);
		});
		const path = model ? await acquireNodModel(model, dir) : undefined;
		await nodDependencies(run, Boolean(model));
		const root = await extractNodSource(run, dir);
		let yaml: string;
		try {
			const saved: Parameters<typeof nodImages>[2] = {};
			for (const { service } of plan.images) {
				const id = record[service];
				if (id) saved[service] = id;
			}
			const images = await nodImages(run, root, saved, async () => {
				Object.assign(record, saved);
				persist();
			});
			record.firewall = await nodFirewall(run, root, record.firewall);
			persist();
			const runtime = await installNodRuntime(root, dir, Boolean(model));
			const compose: Parameters<typeof nodCompose>[0] = {
				...runtime,
				images,
				project,
				secrets,
			};
			if (record.firewall) compose.firewall = record.firewall;
			if (path)
				compose.model = {
					path,
					image: plan.model.image,
					alias: plan.model.alias,
				};
			yaml = nodCompose(compose);
		} finally {
			await rm(dirname(root), { recursive: true, force: true });
		}
		record.phase = "starting";
		persist();
		progress?.("Starting Nod");
		const args = [
			"compose",
			"--project-directory",
			dir,
			"--env-file",
			"/dev/null",
			"--project-name",
			project,
			"--file",
			"-",
		];
		try {
			await run(
				"docker",
				[
					...args,
					"up",
					"--pull",
					"never",
					"--no-build",
					"--detach",
					"--wait",
					"--wait-timeout",
					"300",
				],
				yaml,
			);
		} catch {
			const state = await observeNod(run, record);
			throw new NodError(
				`Nod did not finish starting. Check ${state.unavailable.join(", ") || "Docker"} and retry start. Existing volumes are retained.`,
			);
		}
		progress?.("Checking Nod");
		const unavailable = await confirmNod(run, record, dir);
		if (unavailable.length)
			throw new NodError(
				`Still waiting for ${unavailable.join(", ")}. Check Docker and retry start.`,
			);
		record.phase = "ready";
		persist();
	} finally {
		await store.close();
	}
}

export function createNodCommand(
	owner: NodOwner = (cwd) => ({ cwd }),
	runner = localNodRunner,
): CommandModule {
	return {
		implemented: true,
		run: async ({ args, flags, context, emitProgress }) => {
			const action = args[1] ?? "check";
			const data = {
				command: "yard",
				assistant: "Nod",
				revision: plan.revision,
			};
			try {
				if (
					!["start", "status", "stop", "check"].includes(action) ||
					args.length > 2 ||
					(flags.model !== undefined &&
						(action !== "start" ||
							!isJsonString(flags.model) ||
							!flags.model.trim()))
				)
					throw new NodError(usage);
				const cwd = await realpath(
					isJsonString(flags.cwd)
						? resolve(context.cwd, flags.cwd)
						: context.cwd,
				);
				const home = resolve(
					context.cwd,
					isJsonString(flags.home) ? flags.home : defaultHoboHome(process.env),
				);
				const dir = join(
					home,
					"nod",
					createHash("sha256").update(cwd).digest("hex"),
				);
				const journal = join(dir, "installation.sqlite");
				const run = runner(cwd, dir);
				if (action === "check") {
					await requireNodHost(run);
					return {
						ok: true,
						status: "host_ready",
						message: `Local Docker is available. Use a private Linux amd64 host with 50 GB free, 8 GB RAM or more and extra capacity for local inference. No cloud server is created. ${usage}`,
						data,
					};
				}
				if (action === "start") {
					emitProgress?.("Preparing Nod");
					await verifyNodSource(run);
				}
				if (action !== "start" && !(await fileExists(journal)))
					return {
						ok: true,
						status: "not_installed",
						message: "No Nod installation for this checkout.",
						data,
					};
				await requireNodHost(run);
				await mkdir(dir, { recursive: true, mode: 0o700 });
				const release = acquireLocalDeploymentLock(dir);
				try {
					const selected = isJsonString(flags.model)
						? flags.model === "auto"
							? "auto"
							: await realpath(resolve(process.cwd(), flags.model))
						: null;
					const prior = await fileExists(journal);
					const record = prior ? loadNod(journal) : newNod(selected);
					const persist = () => saveNod(journal, record);
					if (selected && record.model !== selected)
						throw new NodError(
							"Use the original model selection for this installation. Retry start without --model.",
						);
					if (action === "stop") {
						await stopNod(run, record);
						if (record.phase === "ready") record.phase = "stopped";
						persist();
						return {
							ok: true,
							status: "stopped",
							message:
								"Nod is stopped. Its data and sign-in are retained. Use start to resume.",
							data,
						};
					}
					if (action === "start") {
						if (!prior) persist();
						await startNod({
							run,
							dir,
							record,
							persist,
							progress: emitProgress,
							owner: owner(cwd),
						});
					} else {
						const observed = await observeNod(run, record);
						if (!observed.running)
							return {
								ok: true,
								status: record.phase === "stopped" ? "stopped" : "inactive",
								message: "Nod is offline. Run start to resume.",
								data,
							};
						const pending = await confirmNod(run, record, dir);
						if (pending.length)
							throw new NodError(
								`Nod needs attention. Check ${pending.join(", ")} and retry start.`,
							);
					}
					const item = nodEntryName(record.project);
					const model = record.model
						? plan.model.alias
						: "Choose a provider in Nod. Model charges may apply.";
					return {
						ok: true,
						status: "ready_for_sign_in",
						message: `Ready for sign-in at ${nodOrigin}. In your CD secret manager, find ${item} and copy its value into Nod’s access form. ${model}`,
						data: { ...data, origin: nodOrigin, item, model },
					};
				} finally {
					release();
				}
			} catch (error) {
				return {
					ok: false,
					status: "nod_unavailable",
					code: "HOBO_YARD_NOD",
					message:
						error instanceof NodError
							? error.message
							: "Nod could not verify its local installation. Check the pinned checkout, model path, owner session and Docker access. Retry with the original project.",
					remediation: [usage],
					data,
				};
			}
		},
	};
}
