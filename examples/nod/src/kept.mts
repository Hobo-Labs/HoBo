import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isJsonNumber, isJsonString } from "@hobo/core/json";
import { backupPlace, readJournalCopy } from "./journal-copy.mts";
import { exportLayout, upgradeLayout } from "./layouts.mts";
import { hostOf, readAddress } from "./public-address.mts";

const you = "You, on this computer";
const disk = "Disk space on this computer. HoBo bills nothing.";
const until = "None. HoBo sets no expiry, so it stays until you delete it.";
const places = new Map([
	["ssh", "on another computer"],
	["directory", "on another disk"],
]);

const entries = (directory: string): Promise<string[]> =>
	readdir(directory).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});

async function bundlesIn(store: string) {
	const kept = new Set<string>();
	for (const { data, type } of await readJournalCopy(
		join(store, "journal"),
		"nod-retained-bundles",
	)) {
		if (type === "nod.BundleRetained") kept.add(String(data.bundle));
		if (type === "nod.BundleForgotten") kept.delete(String(data.bundle));
	}
	return kept.size;
}

async function addressItems(home: string) {
	const address = await readAddress(home);
	if (!address) return [];
	const host = hostOf(address);
	return [
		...(existsSync(join(home, "local-containers", "nod-public-address"))
			? [
					{
						item: `The container that serves https://${host} and its volume nod-public-address, with the certificate and its private key`,
						custodian: you,
						deadline:
							"None. A running container keeps ports 80 and 443 open and renews the certificate until you stop it.",
						charge: disk,
						next: "In the Nod folder, run `node src/public-proxy.mts stop`. Then run `docker volume rm nod-public-address`.",
					},
				]
			: []),
		{
			item: `DNS records for ${host} and _hobo.${host}, if you created them`,
			custodian: "Your DNS provider",
			deadline: "None. They stay until you remove them.",
			charge: "Set by your DNS provider",
			next: "Remove the A, AAAA and TXT records at your DNS provider. HoBo cannot change them.",
		},
	];
}

async function exportItems(home: string, id: string) {
	const { journal, sealed, work } = exportLayout(home, id);
	const [files, unfinished, events] = await Promise.all([
		entries(sealed),
		entries(work),
		readJournalCopy(journal, "nod-exports"),
	]);
	const ends = events
		.filter(
			({ data, type }) =>
				type === "nod.ExportCreated" && files.includes(String(data.exportId)),
		)
		.map(({ data }) => data.expiresAtMs)
		.filter(isJsonNumber);
	const copied = new Set(
		events
			.filter(({ type }) => type === "nod.ExportRetrieved")
			.map(({ data }) => String(data.place)),
	);
	return [
		...(files.length
			? [
					{
						item: `${files.length} encrypted Nod ${files.length === 1 ? "export" : "exports"} in ${sealed}`,
						custodian: you,
						deadline: `${ends.length ? `Retrieval ends by ${new Date(Math.max(...ends)).toISOString()}. ` : ""}The files stay until you delete them.`,
						charge: disk,
						next: "They hold conversations and credentials, and open only with the entries in your secret store that contain _NOD_EXPORT_. Delete everything in that folder and those entries.",
					},
				]
			: []),
		...(unfinished.length
			? [
					{
						item: `Files of an unfinished export in ${work}`,
						custodian: you,
						deadline: until,
						charge: disk,
						next: "If no export command is running, delete everything in that folder.",
					},
				]
			: []),
		...[...copied].sort().map((place) => ({
			item: `Export copies ${places.get(place) ?? "in another place"} that you chose with --to`,
			custodian: "Whoever runs that place",
			deadline: until,
			charge: "Set by whoever runs that place",
			next: "Delete them in every place you used when you no longer need them. HoBo cannot recall a copy that someone unpacked.",
		})),
	];
}

async function foldersOf(home: string, project: string) {
	const events = await readJournalCopy(
		upgradeLayout(home).journal,
		"nod-upgrades",
	);
	const folders = new Set([project]);
	for (const { data, type } of events) {
		if (type !== "nod.UpgradeStarted") continue;
		const pair = [data.folder, data.recoveryFolder].filter(isJsonString);
		if (pair.includes(project)) for (const each of pair) folders.add(each);
	}
	return [...folders];
}

async function backupItems(home: string, folder: string) {
	const { archives, id, journal, work } = await backupPlace(home, folder);
	const [files, unfinished, events, exported] = await Promise.all([
		entries(archives),
		entries(work),
		readJournalCopy(journal, "nod-backups"),
		exportItems(home, id),
	]);
	const count = files.filter((name) => name.endsWith(".nod")).length;
	const limit = events
		.filter(({ type }) => type === "nod.BackupCompleted")
		.at(-1)?.data.retain;
	const copied = new Set(
		events
			.filter(({ type }) => type === "nod.BackupCopied")
			.map(({ data }) => String(data.place)),
	);
	return [
		...(count
			? [
					{
						item: `${count} encrypted Nod ${count === 1 ? "backup" : "backups"} in ${archives}`,
						custodian: you,
						deadline: `None. ${isJsonNumber(limit) ? `A new backup removes the oldest when there are more than ${limit}. ` : ""}A deleted Nod makes no new backups, so these stay until you delete them.`,
						charge: disk,
						next: "They hold conversations and credentials, and open only with the entry in your secret store that ends in _NOD_BACKUP_KEY. Keep both or delete both.",
					},
				]
			: []),
		...(unfinished.length
			? [
					{
						item: `Files of an unfinished backup or restore in ${work}, which are not encrypted`,
						custodian: you,
						deadline: until,
						charge: disk,
						next: "They can hold conversations and credentials. If no backup command is running, delete everything in that folder.",
					},
				]
			: []),
		...[...copied].sort().map((place) => ({
			item: `Backup copies ${places.get(place) ?? "in another place"} that you chose with --copy-to`,
			custodian: "Whoever runs that place",
			deadline: until,
			charge: "Set by whoever runs that place",
			next: "Delete them in every place you used when you no longer need them. HoBo does not record the addresses.",
		})),
		...exported,
	];
}

export async function localRetained(
	{ hoboHome }: { readonly hoboHome: string },
	projectDir = join(import.meta.dirname, ".."),
) {
	const home = await realpath(hoboHome);
	const project = await realpath(projectDir);
	const store = join(home, "retained", "nod");
	const folders = await foldersOf(home, project);
	const [address, bundles, ...backups] = await Promise.all([
		addressItems(home),
		bundlesIn(store),
		...folders.map((folder) => backupItems(home, folder)),
	]);
	const downloads = [
		join(project, ".assets"),
		upgradeLayout(home).assets,
	].filter((path) => existsSync(path));
	return [
		...address,
		...backups.flat(),
		...(bundles
			? [
					{
						item: `${bundles} retained Nod ${bundles === 1 ? "bundle" : "bundles"} in ${store}`,
						custodian: you,
						deadline: until,
						charge: disk,
						next: `They hold no conversations. In the Nod folder, run \`node src/retained.mts list --home ${home}\` to see which backups need them. Remove one with \`node src/retained.mts forget --home ${home} --bundle <id>\`.`,
					},
				]
			: []),
		...folders
			.filter((folder) => folder !== project && existsSync(folder))
			.map((folder) => ({
				item: `Another Nod folder that an upgrade used, ${folder}`,
				custodian: you,
				deadline: until,
				charge: disk,
				next: "It holds no conversations. Delete it if you use it for nothing else.",
			})),
		...downloads.map((path) => ({
			item: `Downloaded Nod files in ${path}`,
			custodian: you,
			deadline: until,
			charge: disk,
			next: "They hold no conversations. Delete the folder if you will not install Nod again.",
		})),
	];
}
