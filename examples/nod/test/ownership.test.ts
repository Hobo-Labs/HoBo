import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "@hobo/data-node-sqlite/install";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nodBackupJournal } from "../src/backup.mts";
import { nodExportJournal } from "../src/export.mts";
import { readOwnUpgrades } from "../src/upgrade.mts";

let root: string;
let home: string;
let folder: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "nod-owner-")));
	home = join(root, "home");
	folder = join(root, "nod");
	mkdirSync(home);
	mkdirSync(folder);
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function startedByAnotherAccount() {
	const dataDir = join(folder, ".hobo", "local-deployment-events");
	mkdirSync(dataDir, { recursive: true });
	const store = createRuntimeLocalEventStore({
		dataDir,
		clock: { now: () => "2026-12-27T00:00:00.000Z" },
	});
	await store.append(
		"deployment:local",
		[{ type: "deployment.Requested", v: 1, data: {} }],
		{
			expectedSeq: 0,
			actor: { kind: "user", id: "alice" },
			tenant: "default",
		},
	);
	store.close();
}

it.each([
	["backup", nodBackupJournal],
	["export", nodExportJournal],
	["upgrade", readOwnUpgrades],
])(
	"shows the %s report only to the owner of the deployment",
	async (_name, open) => {
		await expect(open(home, folder)).resolves.toBeDefined();
		await startedByAnotherAccount();
		await expect(open(home, folder)).rejects.toThrow(
			"belongs to a different principal",
		);
	},
);
