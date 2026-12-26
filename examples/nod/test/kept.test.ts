import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import { nodBackupJournal } from "../src/backup.mts";
import { openBackupJournal } from "../src/backup-journal.mts";
import { openExportJournal } from "../src/export-journal.mts";
import { backupPlace } from "../src/journal-copy.mts";
import { localRetained } from "../src/kept.mts";
import { exportLayout, upgradeLayout } from "../src/layouts.mts";
import { hostOf } from "../src/public-address.mts";
import { openUpgradeJournal } from "../src/upgrade-journal.mts";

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

async function nodHome() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "nod-kept-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const hoboHome = join(root, "home");
	const project = join(root, "nod");
	await mkdir(join(hoboHome, "local-containers"), { recursive: true });
	await mkdir(project);
	return {
		hoboHome,
		project,
		root,
		kept: () => localRetained({ hoboHome }, project),
	};
}

it("names the public address, also after Nod returned to loopback", async () => {
	const { hoboHome, kept } = await nodHome();
	const address = {
		schemaVersion: "hobo.nod-address/v1",
		baseDomain: "nod.example.com",
		proof: "a".repeat(64),
		active: false,
	} as const;
	const host = hostOf(address);
	await writeFile(
		join(hoboHome, "local-containers/nod-address.json"),
		JSON.stringify(address),
	);
	expect((await kept()).map(({ item }) => item)).toEqual([
		`DNS records for ${host} and _hobo.${host}, if you created them`,
	]);
	await mkdir(join(hoboHome, "local-containers/nod-public-address"));
	const [container, dns] = await kept();
	expect(container?.item).toContain(`https://${host}`);
	expect(container?.next).toContain("node src/public-proxy.mts stop");
	expect(dns?.custodian).toBe("Your DNS provider");
});

it("names each export until its file is gone, and the copies of it", async () => {
	const { hoboHome, kept, project } = await nodHome();
	const { id } = await backupPlace(hoboHome, project);
	const { journal, sealed, work } = exportLayout(hoboHome, id);
	const exportId = "1f".repeat(8);
	const file = join(sealed, exportId);
	await mkdir(file, { recursive: true });
	await mkdir(join(work, "unfinished"), { recursive: true });
	await mkdir(journal);
	const events = openExportJournal(journal, Date.now);
	onTestFinished(() => events.close());
	const digest = `sha256:${"a".repeat(64)}`;
	await events.record({
		type: "nod.ExportCreated",
		data: {
			exportId,
			backup: digest,
			archive: digest,
			sums: digest,
			owner: digest,
			bytes: 1,
			capturedAtMs: 1,
			createdAtMs: 1,
			expiresAtMs: Date.parse("2026-12-27T00:00:00Z"),
		},
	});
	await events.record({
		type: "nod.ExportRetrieved",
		data: { exportId, place: "ssh", retrievedAtMs: 1 },
	});
	const copy = "Export copies on another computer that you chose with --to";
	const listed = await kept();
	expect(listed.map(({ item }) => item)).toEqual([
		`1 encrypted Nod export in ${sealed}`,
		`Files of an unfinished export in ${work}`,
		copy,
	]);
	expect(listed[0]?.deadline).toBe(
		"Retrieval ends by 2026-12-27T00:00:00.000Z. The files stay until you delete them.",
	);
	await rm(file, { recursive: true });
	await rm(join(work, "unfinished"), { recursive: true });
	expect((await kept()).map(({ item }) => item)).toEqual([copy]);
});

it("names what an upgrade left in the other folder, but not another Nod", async () => {
	const { hoboHome, kept, project, root } = await nodHome();
	const recoveryFolder = join(root, "recovery");
	const other = join(root, "other");
	const { assets, journal } = upgradeLayout(hoboHome);
	await mkdir(assets, { recursive: true });
	await mkdir(journal);
	await mkdir(recoveryFolder);
	await mkdir(other);
	const events = openUpgradeJournal(journal, Date.now);
	onTestFinished(() => events.close());
	const digest = `sha256:${"a".repeat(64)}`;
	for (const folder of [project, other])
		await events.record({
			type: "nod.UpgradeStarted",
			data: {
				project: "c".repeat(64),
				folder,
				recoveryFolder: folder === other ? join(root, "third") : recoveryFolder,
				from: "a".repeat(40),
				to: "b".repeat(40),
				images: { server: digest, workspace: digest, browser: digest },
				canary: false,
				stoppingAtMs: 1,
			},
		});
	const { archives } = await backupPlace(hoboHome, recoveryFolder);
	const unrelated = await backupPlace(hoboHome, other);
	for (const directory of [archives, unrelated.archives]) {
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "one.nod"), "");
	}
	expect((await kept()).map(({ item }) => item)).toEqual([
		`1 encrypted Nod backup in ${archives}`,
		`Another Nod folder that an upgrade used, ${recoveryFolder}`,
		`Downloaded Nod files in ${assets}`,
	]);
	await rm(recoveryFolder, { recursive: true });
	expect((await kept()).map(({ item }) => item)).toEqual([
		`1 encrypted Nod backup in ${archives}`,
		`Downloaded Nod files in ${assets}`,
	]);
});
