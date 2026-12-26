import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isJsonNumber } from "@hobo/core/json";
import { backupPlace, readJournalCopy } from "./journal-copy.mts";

const you = "You, on this computer";
const disk = "Disk space on this computer. HoBo bills nothing.";
const until = "None. HoBo sets no expiry, so it stays until you delete it.";
const places = new Map([
	["ssh", "on another computer"],
	["directory", "on another disk"],
]);

const entries = (directory: string) =>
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

export async function localRetained(
	{ hoboHome }: { readonly hoboHome: string },
	projectDir = join(import.meta.dirname, ".."),
) {
	const home = await realpath(hoboHome);
	const store = join(home, "retained", "nod");
	const assets = join(await realpath(projectDir), ".assets");
	const { archives, journal, work } = await backupPlace(home, projectDir);
	const [files, unfinished, events, bundles] = await Promise.all([
		entries(archives),
		entries(work),
		readJournalCopy(journal, "nod-backups"),
		bundlesIn(store),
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
		...(existsSync(assets)
			? [
					{
						item: `Downloaded Nod files in ${assets}`,
						custodian: you,
						deadline: until,
						charge: disk,
						next: "They hold no conversations. Delete the folder if you will not install Nod again.",
					},
				]
			: []),
	];
}
