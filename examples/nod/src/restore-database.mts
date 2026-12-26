import { createDecipheriv } from "node:crypto";

import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	parseJsonValue,
} from "@hobo/core/json";

export type Query = (sql: string) => Promise<string>;

const nonceBytes = 12;
const tagBytes = 16;

const sealedValues = {
	vault_key_check: "'nod-vault-v1', owner_id, 'nod:vault', 'key-check'",
	vault_entries: "'nod-vault-v1', owner_id, origin, id",
	vault_cards: "'nod-vault-card-v1', owner_id, id",
	vault_app_grants: "'nod-app-grant-v1', owner_id, id",
	channel_settings: "'nod-channel-settings-v1', owner_id, provider",
	channel_session_keys: "'nod', 'channel-session', owner_id, 'whatsapp', slot",
} as const;

const quietly =
	"SET log_statement = 'none'; SET log_min_error_statement = 'panic';";

export async function setDatabasePassword(query: Query, password: string) {
	if (!/^[0-9a-f]{64}$/u.test(password))
		throw new Error("The backup holds no usable database password.");
	await query(`${quietly} ALTER ROLE nod PASSWORD '${password}';`);
}

function opens(row: string, key: Buffer) {
	const value = parseJsonValue(row);
	const { binding, sealed } = isJsonObject(value) ? value : {};
	if (!isJsonArray(binding) || !isJsonString(sealed)) return false;
	const bytes = Buffer.from(sealed, "base64");
	if (bytes.length < nonceBytes + tagBytes) return false;
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			bytes.subarray(0, nonceBytes),
			{ authTagLength: tagBytes },
		);
		decipher.setAAD(Buffer.from(JSON.stringify(binding)));
		decipher.setAuthTag(bytes.subarray(nonceBytes, nonceBytes + tagBytes));
		decipher.update(bytes.subarray(nonceBytes + tagBytes)).fill(0);
		decipher.final();
		return true;
	} catch {
		return false;
	}
}

async function countSealedValues(query: Query, vaultKey: string) {
	const names = Object.keys(sealedValues).map((name) => `'${name}'`);
	const present = (
		await query(
			`SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname IN (${names.join(", ")});`,
		)
	).split("\n");
	const reads = Object.entries(sealedValues).flatMap(([table, binding]) =>
		present.includes(table)
			? [
					`SELECT json_build_object('binding', json_build_array(${binding}), 'sealed', ciphertext) FROM ${table} WHERE ciphertext <> '';`,
				]
			: [],
	);
	const rows = reads.length
		? (await query(reads.join("\n"))).split("\n").filter(Boolean)
		: [];
	const key = Buffer.from(vaultKey, "base64");
	try {
		if (!rows.every((row) => opens(row, key)))
			throw new Error(
				"The saved Vault key does not open every protected value in this backup. Use another backup.",
			);
	} finally {
		key.fill(0);
	}
	return rows.length;
}

export const countMessages = async (query: Query) =>
	Number(await query("SELECT count(*) FROM messages;"));

export async function inspectRestoredData(query: Query, vaultKey: string) {
	const newest = parseJsonValue(
		await query(
			"SELECT json_build_array(floor(extract(epoch FROM greatest((SELECT max(created_at) FROM messages), (SELECT max(greatest(created_at, started_at, finished_at)) FROM turns))) * 1000));",
		),
	);
	const [at] = isJsonArray(newest) ? newest : [];
	return {
		messages: await countMessages(query),
		lastChangeAtMs: isJsonNumber(at) ? at : null,
		sealedValues: await countSealedValues(query, vaultKey),
	};
}
