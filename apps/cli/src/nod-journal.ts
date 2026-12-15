import { randomBytes } from "node:crypto";
import { nodBuildPlan } from "@hobo/manifest-recipes";
import { openSqlite } from "@hobo-labs/core/sqlite";
import { z } from "zod";
import { NodError } from "./nod-local.js";

const image = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const state = z.object({
	project: z.string().regex(/^hobo-nod-[0-9a-f]{16}$/u),
	revision: z.literal(nodBuildPlan().revision),
	model: z.string().nullable(),
	phase: z.enum(["preparing", "starting", "ready", "stopped"]),
	server: image.nullable(),
	browser: image.nullable(),
	workspace: image.nullable(),
	firewall: image.nullable(),
});

export type NodInstallation = z.infer<typeof state>;

export function loadNod(path: string) {
	const db = openSqlite(path, { readOnly: true });
	try {
		const entry = db
			.prepare("SELECT * FROM installation WHERE rowid = 1")
			.get();
		if (!entry)
			throw new NodError(
				"Restore the original installation journal before starting Nod.",
			);
		return state.parse(entry);
	} finally {
		db.close();
	}
}

export function saveNod(path: string, record: NodInstallation) {
	const {
		project,
		revision,
		model,
		phase,
		server,
		browser,
		workspace,
		firewall,
	} = state.parse(record);
	const db = openSqlite(path);
	try {
		db.exec(
			"PRAGMA synchronous = FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS installation (project TEXT NOT NULL, revision TEXT NOT NULL, model TEXT, phase TEXT NOT NULL, server TEXT, browser TEXT, workspace TEXT, firewall TEXT) STRICT",
		);
		db.prepare(
			"INSERT OR REPLACE INTO installation(rowid, project, revision, model, phase, server, browser, workspace,firewall) VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			project,
			revision,
			model,
			phase,
			server,
			browser,
			workspace,
			firewall,
		);
		db.exec("COMMIT");
	} finally {
		db.close();
	}
}

export function newNod(model: string | null): NodInstallation {
	return {
		project: `hobo-nod-${randomBytes(8).toString("hex")}`,
		revision: nodBuildPlan().revision,
		model,
		phase: "preparing",
		server: null,
		browser: null,
		workspace: null,
		firewall: null,
	};
}
