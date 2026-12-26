import { createHash } from "node:crypto";

import type { BackupHost } from "./backup-host.mts";
import type { ServiceContainer } from "./backup-installation.mts";
import { backupHelperImage } from "./release.ts";
import {
	countMessages,
	inspectRestoredData,
	type Query,
} from "./restore-database.mts";
import type { FailureReason, Observation } from "./upgrade-journal.mts";

const digestOf = (text: string) =>
	`sha256:${createHash("sha256").update(text).digest("hex")}` as const;

const schema = `SELECT line FROM (
SELECT concat_ws(' ', 'column', table_name, column_name, data_type, is_nullable, column_default) AS line FROM information_schema.columns WHERE table_schema = 'public'
UNION ALL SELECT concat_ws(' ', 'trigger', pg_get_triggerdef(t.oid)) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
) AS lines ORDER BY line COLLATE "C";`;

const history = (untilMs: number) =>
	`SELECT encode(sha256(convert_to(concat_ws(' ', id, role, extract(epoch FROM created_at), thread_id, text), 'UTF8')), 'hex') FROM messages WHERE created_at <= to_timestamp(${untilMs / 1000}) ORDER BY id;`;

const lines = (text: string) => text.split("\n").filter(Boolean);

async function countRows(query: Query, table: string, condition: string) {
	const present = await query(`SELECT to_regclass('public.${table}');`);
	return present
		? Number(await query(`SELECT count(*) FROM ${table} WHERE ${condition};`))
		: 0;
}

async function readFiles(
	host: BackupHost,
	containers: readonly ServiceContainer[],
	signal: AbortSignal,
) {
	const volume = containers
		.flatMap(({ volumes }) => volumes)
		.find((name) => name.endsWith("_workspace-data"));
	if (!volume) throw new Error("Nod’s workspace volume is missing.");
	return lines(
		await host.measure(
			[
				"run",
				"--rm",
				"--network",
				"none",
				"--read-only",
				"--cap-drop",
				"ALL",
				"--cap-add",
				"DAC_OVERRIDE",
				"--security-opt",
				"no-new-privileges:true",
				"--mount",
				`type=volume,src=${volume},dst=/data,readonly`,
				"--workdir",
				"/data",
				"--entrypoint",
				"sh",
				backupHelperImage,
				"-c",
				"find . -type f -exec sha256sum {} + | LC_ALL=C sort",
			],
			signal,
		),
	);
}

export async function observe({
	containers,
	host,
	query,
	signal,
	untilMs,
	vaultKey,
}: {
	readonly containers: readonly ServiceContainer[];
	readonly host: BackupHost;
	readonly query: Query;
	readonly signal: AbortSignal;
	readonly untilMs: number;
	readonly vaultKey: string;
}): Promise<Observation> {
	const files = await readFiles(host, containers, signal);
	const { sealedValues } = await inspectRestoredData(query, vaultKey);
	return {
		messages: await countMessages(query),
		historySha256: digestOf(await query(history(untilMs))),
		files: files.length,
		filesSha256: digestOf(files.join("\n")),
		sealedValues,
		credentials: await countRows(query, "vault_entries", "ciphertext <> ''"),
		channels: await countRows(query, "channel_settings", "true"),
		channelsOn: await countRows(query, "channel_settings", "enabled"),
		schemaSha256: digestOf(await query(schema)),
	};
}

export function difference(
	before: Observation,
	after: Observation,
	{ usedSince = false }: { readonly usedSince?: boolean } = {},
): FailureReason | undefined {
	if (
		after.messages < before.messages ||
		after.historySha256 !== before.historySha256
	)
		return "history";
	if (usedSince) return undefined;
	if (after.files !== before.files || after.filesSha256 !== before.filesSha256)
		return "files";
	if (
		after.sealedValues < before.sealedValues ||
		after.credentials !== before.credentials
	)
		return "credentials";
	return after.channels !== before.channels ||
		after.channelsOn !== before.channelsOn
		? "channels"
		: undefined;
}
