import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { CommandResult } from "@hobo/commands";
import type { JsonObject } from "@hobo/core";
import { z } from "zod";
import { resolveAgentPrincipal } from "./credential-presenter.js";
import {
	applicationModule,
	type RetainedItem,
} from "./local-application-module.js";
import {
	dockerCommand,
	LocalContainerQuarantineError,
	volumesOf,
} from "./local-container-engine.js";
import {
	containerProjectIdentity,
	fingerprint,
	readContainerApproval,
} from "./local-container-plan.js";
import {
	clearDataRemoval,
	clearUnfinishedRestore,
	markDataRemoval,
	ownerEntryPrefix,
} from "./local-container-restore.js";
import { clearSetupRecord } from "./local-container-setup.js";
import { withContainerLifecycle } from "./local-containers.js";
import { type DockerObject, objectsOf } from "./local-trial.js";

class LocalRemovalChanged extends Error {}
export type WhileStopped = <T>(then: () => Promise<T>) => Promise<T>;
type RemovedItem = Readonly<{
	kind: DockerObject["kind"];
	id: string;
	item: string;
	charge: string;
}>;
export type RemovalInventory = Readonly<{
	approvalDigest: string;
	inventoryRef: string;
	removes: readonly RemovedItem[];
	keeps: readonly RetainedItem[];
}>;

const stopTimeoutMs = 60_000;
const onThisComputer = "Disk space on this computer. HoBo bills nothing.";
const untilDeleted = "None. It stays until you delete it.";
const you = "You, on this computer";
const line = z.string().regex(/^[^\p{Cc}]{1,1000}$/u);
const retained = z
	.array(
		z.object({
			item: line,
			custodian: line,
			deadline: line,
			charge: line,
			next: line,
		}),
	)
	.max(50);

const anonymousVolume = /^[a-f0-9]{64}$/u;
const pendingRecord = z.array(z.string().regex(anonymousVolume));
const unclaimedVolumes = [
	"volume",
	"ls",
	"--quiet",
	"--filter",
	"dangling=true",
	"--filter",
	"label=com.docker.volume.anonymous",
];

const connectedAccounts: RetainedItem = {
	item: "Provider records and accounts you connected separately",
	custodian: "Each provider",
	deadline: "Set by the provider",
	charge:
		"Set by the provider. A bill for earlier use can still arrive after the deletion.",
	next: "Check each provider's bill, and revoke the access you gave there. Deleting this installation does neither.",
};

const unreadableApplication: RetainedItem = {
	item: "Backups and other data this app keeps outside its containers",
	custodian: "Unknown. The app could not be asked.",
	deadline: "Unknown",
	charge: "Unknown",
	next: "Check the app's own guide for its backups before you delete anything else.",
};

const silentApplication: RetainedItem = {
	item: "Backups and other data this app may keep outside its containers. The app does not list them",
	custodian: "You, or wherever you put them",
	deadline: "Unknown",
	charge: "Unknown",
	next: "Check the app's own guide for its backups and copies.",
};

const removeCommand = {
	container: "docker rm --force",
	network: "docker network rm",
	volume: "docker volume rm",
} as const;

async function applicationItems(projectDir: string, hoboHome: string) {
	try {
		const loaded = await applicationModule(projectDir, true);
		const listed = loaded?.module.localRetained;
		return listed
			? retained.parse(await listed({ hoboHome }))
			: [silentApplication];
	} catch {
		return [unreadableApplication];
	}
}

const removedPath = (hoboHome: string, id: string) =>
	join(hoboHome, "local-containers", `${id}.deleted`);

export async function lastRemoval(hoboHome: string, id: string) {
	try {
		return Date.parse(await readFile(removedPath(hoboHome, id), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function localRemoval(
	{ projectDir, hoboHome }: { projectDir: string; hoboHome: string },
	run = dockerCommand,
) {
	const { id, projectName } = containerProjectIdentity(projectDir);
	const pendingPath = join(hoboHome, "local-containers", `${id}.removal.json`);

	async function pendingVolumes() {
		const recorded = await readFile(pendingPath, "utf8").catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return "[]";
				throw error;
			},
		);
		return pendingRecord.parse(JSON.parse(recorded));
	}

	async function recordPending(names: readonly string[]) {
		if (!names.length) return;
		const next = `${pendingPath}.next`;
		await writeFile(next, JSON.stringify(names), { mode: 0o600 });
		await rename(next, pendingPath);
	}

	async function inventory(): Promise<RemovalInventory> {
		const { approval, digest } = await readContainerApproval(
			projectDir,
			hoboHome,
		);
		const images = new Set(
			Object.values(approval.images).flatMap((image) => image ?? []),
		);
		const [objects, pending, volumes, unclaimed, present, kept] =
			await Promise.all([
				objectsOf(projectName, run),
				pendingVolumes(),
				run(["volume", "ls", "--quiet"]),
				run(unclaimedVolumes),
				run(["image", "ls", "--quiet", "--no-trunc"]),
				applicationItems(projectDir, hoboHome),
			]);
		const adopted = new Set(
			approval.destination?.adoptedVolumes.map(
				(key) => `${projectName}_${key}`,
			),
		);
		const created = ({
			approval: approvedBy,
			kind,
			name,
			project,
		}: DockerObject) =>
			project === projectName &&
			(kind === "container"
				? /^sha256:[a-f0-9]{64}$/u.test(approvedBy ?? "")
				: kind === "network" || !adopted.has(name));
		const removes: RemovedItem[] = objects
			.filter(created)
			.map(({ kind, id: objectId, name }) => ({
				kind,
				id: objectId ?? name,
				item: `${kind} ${name}`,
				charge: onThisComputer,
			}));
		const mounted = await volumesOf(
			removes.flatMap((entry) => (entry.kind === "container" ? entry.id : [])),
			run,
		);
		const existing = new Set(volumes.split("\n"));
		const anonymous = new Set([
			...mounted.filter((name) => anonymousVolume.test(name)),
			...pending.filter((name) => existing.has(name)),
		]);
		for (const name of anonymous)
			removes.push({
				kind: "volume",
				id: name,
				item: `volume ${name} (created with a container)`,
				charge: onThisComputer,
			});
		removes.sort((left, right) => (left.item < right.item ? -1 : 1));
		const imagesHere = new Set(
			present.split("\n").filter((image) => images.has(image)),
		);
		const unnamed = unclaimed
			.split("\n")
			.filter((name) => anonymousVolume.test(name) && !anonymous.has(name))
			.sort();
		const secrets = Object.values(approval.secrets).some(Boolean);
		const keeps: RetainedItem[] = [
			...objects
				.filter((object) => !created(object))
				.map(({ kind, name }) => ({
					item: `${kind} ${name}, which HoBo did not create`,
					custodian: you,
					deadline: untilDeleted,
					charge: onThisComputer,
					next: `If you no longer need it, run \`${removeCommand[kind]} ${name}\`.`,
				})),
			...(unnamed.length
				? [
						{
							item: `${unnamed.length} unnamed Docker ${unnamed.length === 1 ? "volume" : "volumes"} that no container uses. HoBo cannot tell which app made them, so they can hold data of this one`,
							custodian: you,
							deadline: untilDeleted,
							charge: onThisComputer,
							next: "List them with `docker volume ls --filter dangling=true` and remove the ones you do not need with `docker volume rm`.",
						},
					]
				: []),
			...(approval.socketService
				? [
						{
							item: `Any Docker objects that service ${approval.socketService} created itself. It could use Docker directly, and HoBo cannot tell which objects are its own`,
							custodian: you,
							deadline: untilDeleted,
							charge: onThisComputer,
							next: "List what is left with `docker ps --all`, `docker volume ls` and `docker network ls`, and remove what belongs to this app.",
						},
					]
				: []),
			...kept,
			...(imagesHere.size
				? [
						{
							item: `${imagesHere.size} Docker ${imagesHere.size === 1 ? "image" : "images"} this installation was approved with`,
							custodian: you,
							deadline: untilDeleted,
							charge: onThisComputer,
							next: `If no other app uses them, run \`docker image rm ${[...imagesHere].map((image) => image.slice(7, 19)).join(" ")}\`.`,
						},
					]
				: []),
			...(secrets
				? [
						{
							item: `Entries that start with ${ownerEntryPrefix(id)} in your secret store`,
							custodian: "Your secret store",
							deadline: untilDeleted,
							charge: "Set by your secret store",
							next: "HoBo cannot delete store entries. Delete them in the store when no backup needs them.",
						},
					]
				: []),
			{
				item: `The approval and history of this installation, in ${join(hoboHome, "local-containers")} and ${join(projectDir, ".hobo")}`,
				custodian: you,
				deadline: untilDeleted,
				charge: onThisComputer,
				next: "Keep them while you need the record.",
			},
			connectedAccounts,
		];
		return {
			approvalDigest: digest,
			inventoryRef: fingerprint(
				JSON.stringify([
					id,
					digest,
					removes.map((entry) => entry.id),
					keeps.map(({ item }) => item),
				]),
			),
			removes,
			keeps,
		};
	}

	async function finish() {
		const { approval } = await readContainerApproval(projectDir, hoboHome);
		if (!approval.destination?.adoptedVolumes.length)
			await clearUnfinishedRestore(hoboHome, id);
		await clearSetupRecord(hoboHome, id);
		await clearDataRemoval(hoboHome, id);
		await rm(pendingPath, { force: true });
		await writeFile(removedPath(hoboHome, id), new Date().toISOString(), {
			mode: 0o600,
		});
	}

	const confirmDeleted = () =>
		withContainerLifecycle(hoboHome, id, async () => {
			if ((await inventory()).removes.length) return false;
			await finish();
			return true;
		});

	async function unchanged(confirmed: RemovalInventory) {
		const current = await inventory();
		if (current.approvalDigest !== confirmed.approvalDigest)
			throw new LocalRemovalChanged("The approval changed after you confirmed");
		const expected = new Set(confirmed.removes.map((entry) => entry.id));
		const added = current.removes.find((entry) => !expected.has(entry.id));
		if (added)
			throw new LocalRemovalChanged(
				`${added.item} appeared after you confirmed`,
			);
		return current;
	}

	async function removeConfirmed(confirmed: RemovalInventory) {
		return withContainerLifecycle(hoboHome, id, async () => {
			const before = await unchanged(confirmed);
			const attempt = async (
				kind: DockerObject["kind"],
				...args: readonly string[]
			) => {
				const targets = before.removes
					.filter((entry) => entry.kind === kind)
					.map((entry) => entry.id);
				if (targets.length)
					await run([...args, ...targets], undefined, stopTimeoutMs).catch(
						() => undefined,
					);
			};
			await attempt("container", "stop", "-t", "10");
			await attempt("container", "rm", "--force");
			await attempt("network", "network", "rm");
			if (before.removes.some((entry) => entry.kind === "volume"))
				await markDataRemoval(hoboHome, id);
			await attempt("volume", "volume", "rm", "--force");
			const after = await inventory();
			if (!after.removes.length) await finish();
			return after;
		});
	}

	async function remove(
		confirmed: RemovalInventory,
		stopped: WhileStopped = (then) => then(),
	) {
		await unchanged(confirmed);
		await recordPending(
			confirmed.removes
				.filter(
					(entry) => entry.kind === "volume" && anonymousVolume.test(entry.id),
				)
				.map((entry) => entry.id),
		);
		return stopped(() => removeConfirmed(confirmed));
	}

	return { confirmDeleted, inventory, remove };
}

const describe = ({ removes, keeps }: RemovalInventory, removing: string) =>
	[
		removes.length ? removing : "Nothing is left to delete.",
		...removes.map(({ item }) => `  - ${item}`),
		"Not deleted:",
		...keeps.map(
			({ charge, custodian, deadline, item, next }) =>
				`  - ${item}\n    Held by: ${custodian}\n    Ends: ${deadline}\n    Cost: ${charge}\n    Next: ${next}`,
		),
	].join("\n");

const summary = ({ inventoryRef, keeps, removes }: RemovalInventory) => ({
	inventoryRef,
	remaining: removes.map(({ item }) => item),
	kept: keeps.map((entry) => ({ ...entry })),
});

export type DeletionTerminal = Readonly<{
	interactive: boolean;
	write: (text: string) => void;
	question: (text: string) => Promise<string>;
}>;

export function ownerTerminal(env: NodeJS.ProcessEnv): DeletionTerminal {
	return {
		interactive:
			Boolean(process.stdin.isTTY && process.stderr.isTTY) &&
			resolveAgentPrincipal(env) === null,
		write: (text) => process.stderr.write(`${text}\n`),
		async question(text) {
			const terminal = createInterface({
				input: process.stdin,
				output: process.stderr,
			});
			try {
				return await terminal.question(text);
			} finally {
				terminal.close();
			}
		},
	};
}

const refusal = (
	code: string,
	message: string,
	remediation: readonly string[],
	data: JsonObject = {},
): CommandResult => ({
	ok: false,
	status: "refused",
	code,
	message: `hobo down: ${message}`,
	remediation,
	data: { command: "down", ...data },
});

export async function deleteLocalInstallation({
	name,
	removal,
	stopped,
	terminal,
	whatIf,
}: {
	readonly name: string;
	readonly removal: ReturnType<typeof localRemoval>;
	readonly stopped: WhileStopped;
	readonly terminal: DeletionTerminal;
	readonly whatIf: boolean;
}): Promise<CommandResult> {
	const unread = () =>
		refusal(
			"HOBO_LOCAL_DELETE_UNREADABLE",
			"could not read the approval or the Docker objects of this installation, so nothing was deleted.",
			[
				"Check that Docker answers with `docker info`, and that the approval file is still in place. Then run `hobo down --delete` again.",
			],
		);
	const planned = await removal.inventory().catch(() => undefined);
	if (!planned) return unread();
	const { inventoryRef } = planned;
	if (!planned.removes.length && !whatIf) {
		await removal.remove(planned, stopped);
		return {
			ok: true,
			status: "destroyed",
			code: "HOBO_OK",
			message: describe(planned, ""),
			data: { command: "down", deleted: [], ...summary(planned) },
		};
	}
	const listing = describe(
		planned,
		`This deletes ${name} and all data stored in it. It cannot be undone:`,
	);
	if (whatIf)
		return {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message: listing,
			data: {
				command: "down",
				whatIf: true,
				inventoryRef,
				wouldDelete: planned.removes.map(({ item }) => item),
				wouldKeep: summary(planned).kept,
			},
		};
	if (!terminal.interactive)
		return refusal(
			"HOBO_LOCAL_DELETE_UNCONFIRMED",
			"deleting needs the owner to confirm in a terminal. Nothing was deleted.",
			[
				"Run `hobo down --delete` in your own terminal.",
				"Run `hobo down --delete --what-if` to see what would be deleted.",
				"Run `hobo down` to stop it and keep the data.",
			],
			{ inventoryRef },
		);
	const phrase = `delete ${name} ${inventoryRef.slice(0, 8)}`;
	terminal.write(
		`${listing}\nTo stop it and keep the data instead, press Enter and run \`hobo down\`.`,
	);
	const answer = await terminal
		.question(`Type "${phrase}" to delete: `)
		.catch(() => "");
	if (answer.trim() !== phrase)
		return refusal(
			"HOBO_LOCAL_DELETE_UNCONFIRMED",
			"the confirmation did not match. Nothing was deleted.",
			["Run `hobo down --delete` to try again."],
			{ inventoryRef },
		);
	const confirmed = await removal.inventory().catch(() => undefined);
	if (!confirmed) return unread();
	const changed = () =>
		refusal(
			"HOBO_LOCAL_DELETE_CHANGED",
			"the installation changed while you were confirming. Nothing was deleted.",
			["Run `hobo down --delete` to see the current list."],
		);
	if (confirmed.inventoryRef !== inventoryRef) return changed();
	let problem = "";
	let stopping = false;
	let after: RemovalInventory | undefined;
	try {
		after = await removal.remove(confirmed, (then) => {
			stopping = true;
			return stopped(then);
		});
	} catch (error) {
		if (error instanceof LocalContainerQuarantineError) throw error;
		if (error instanceof LocalRemovalChanged && !stopping) return changed();
		problem = error instanceof Error ? ` ${error.message}.` : "";
		after = await removal.inventory().catch(() => undefined);
	}
	if (after && !after.removes.length)
		return {
			ok: true,
			status: "destroyed",
			code: "HOBO_OK",
			message: `Deleted ${name}: ${confirmed.removes.length} Docker objects and the data in them.\n${describe(after, "")}`,
			data: {
				command: "down",
				deleted: confirmed.removes.map(({ item }) => item),
				...summary(after),
			},
		};
	const left = after ?? confirmed;
	return {
		ok: false,
		status: "needs-human",
		code: "HOBO_LOCAL_DELETE_PENDING",
		message: `hobo down: the deletion is not finished.${problem}\n${describe(
			left,
			after ? "Still here:" : "HoBo could not check whether these are gone:",
		)}`,
		remediation: [
			"Check that Docker answers with `docker info`, then run `hobo down --delete` again. It deletes only what is left.",
		],
		data: { command: "down", ...summary(left) },
	};
}
