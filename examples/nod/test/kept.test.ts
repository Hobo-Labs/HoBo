import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import { nodBackupJournal } from "../src/backup.mts";
import { openBackupJournal } from "../src/backup-journal.mts";
import { localRetained } from "../src/kept.mts";

it("names the backups, copies and bundles that outlive a deleted Nod", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "nod-kept-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const hoboHome = join(root, "home");
	const project = join(root, "nod");
	await mkdir(hoboHome);
	await mkdir(project);
	const kept = () => localRetained({ hoboHome }, project);
	expect(await kept()).toEqual([]);

	const journal = await nodBackupJournal(hoboHome, project);
	const archives = join(journal, "../archives");
	await mkdir(archives, { recursive: true });
	await mkdir(journal, { recursive: true });
	await writeFile(join(archives, "one.nod"), "");
	await writeFile(join(archives, "two.nod"), "");
	await writeFile(join(archives, "three.nod.partial"), "");
	const events = openBackupJournal(journal, Date.now);
	for (const place of ["ssh", "directory", "ssh"] as const)
		await events.record({
			type: "nod.BackupCopied",
			data: { archive: `sha256:${"a".repeat(64)}`, copiedAtMs: 1, place },
		});
	events.close();
	await mkdir(join(journal, "../work/staged"), { recursive: true });
	const store = join(hoboHome, "retained/nod");
	const bundles = createRuntimeLocalEventStore({
		dataDir: join(store, "journal"),
	});
	onTestFinished(() => bundles.close());
	const record = (type: string, bundle: string, expectedSeq: number) =>
		bundles.append(
			"nod-retained-bundles",
			[{ type, v: 1, data: { bundle: `sha256:${bundle.repeat(64)}` } }],
			{
				expectedSeq,
				actor: { kind: "user", id: "nod-owner" },
				tenant: "nod",
			},
		);
	await record("nod.BundleRetained", "b", 0);
	await mkdir(join(project, ".assets"));

	const listed = await kept();
	expect(listed.map(({ item }) => item)).toEqual([
		`2 encrypted Nod backups in ${archives}`,
		`Files of an unfinished backup or restore in ${join(journal, "../work")}, which are not encrypted`,
		"Backup copies on another disk that you chose with --copy-to",
		"Backup copies on another computer that you chose with --copy-to",
		`1 retained Nod bundle in ${store}`,
		`Downloaded Nod files in ${join(project, ".assets")}`,
	]);
	expect(listed[0]?.next).toContain("_NOD_BACKUP_KEY");
	expect(listed[2]?.custodian).toBe("Whoever runs that place");
	expect(await kept()).toEqual(listed);
	await record("nod.BundleForgotten", "b", 1);
	expect((await kept()).map(({ item }) => item)).not.toContain(listed[4]?.item);
});
