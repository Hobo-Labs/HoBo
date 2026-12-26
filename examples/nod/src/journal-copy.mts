import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import "@hobo/data-node-sqlite/install";
import { isJsonObject, type JsonObject } from "@hobo/core/json";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

export async function backupPlace(
	hoboHome: string,
	projectDir = join(import.meta.dirname, ".."),
) {
	const folder = existsSync(projectDir)
		? await realpath(projectDir)
		: projectDir;
	const id = createHash("sha256").update(folder).digest("hex");
	const root = join(await realpath(hoboHome), "backups", "nod", id);
	return {
		id,
		archives: join(root, "archives"),
		journal: join(root, "journal"),
		work: join(root, "work"),
	};
}

async function copyJournal(source: string, target: string) {
	const files = ["", "-wal"];
	const state = () =>
		Promise.all(
			files.map((suffix) =>
				stat(source + suffix).then(
					({ ino, size, ctimeMs }) => `${ino}-${size}-${ctimeMs}`,
					() => undefined,
				),
			),
		);
	for (let attempt = 0; attempt < 5; attempt++) {
		const before = await state();
		await Promise.all(
			files.map(async (suffix, index) => {
				await rm(target + suffix, { force: true });
				if (before[index])
					await copyFile(source + suffix, target + suffix).catch((error) => {
						if (error.code !== "ENOENT") throw error;
					});
			}),
		);
		if (isDeepStrictEqual(before, await state())) return;
		await sleep(50);
	}
	throw new Error("The backup journal kept changing.");
}

export async function readJournalCopy(directory: string, stream: string) {
	if (!existsSync(defaultDbPath(directory))) return [];
	const copy = await mkdtemp(join(tmpdir(), "nod-journal-copy-"));
	try {
		await copyJournal(defaultDbPath(directory), defaultDbPath(copy));
		const store = createRuntimeLocalEventStore({ dataDir: copy });
		try {
			const events: { type: string; data: JsonObject }[] = [];
			for await (const { data, type } of store.read(stream))
				if (isJsonObject(data)) events.push({ type, data });
			return events;
		} finally {
			store.close();
		}
	} finally {
		await rm(copy, { recursive: true, force: true });
	}
}
