/**
 * The `bitwarden` SecretsPort (ADR-0113): one Secrets Manager secret per key
 * in the bound project. `valueRef` names the organization, project and
 * secret id, never the value.
 *
 * Not secretless: Bitwarden Secrets Manager machine accounts sign in with an
 * access token (no workload-identity federation documented, checked
 * 2026-11-12). HoBo uses this port on the owner's side, not for the hosted
 * relay's runtime reads (ADR-0179 amendment "Secretless first").
 */

import { setTimeout as delay } from "node:timers/promises";
import type { SecretsAccessResult, SecretsPort } from "@hobo/identity-core";
import {
	type ParsedBitwardenBinding,
	parseBitwardenSecretName,
} from "./binding.js";
import { BitwardenError } from "./errors.js";
import type { BitwardenSdkClient, BitwardenSecret } from "./sdk-port.js";

const HOBO_MARK = "managed-by=hobo";

function madeByHobo(secret: BitwardenSecret): boolean {
	return secret.note.split("\n").some((line) => line.trim() === HOBO_MARK);
}

export function bitwardenSecretRef(
	binding: ParsedBitwardenBinding,
	secretId: string,
): string {
	return `bitwarden://${binding.organizationId}/${binding.projectId}/${secretId}`;
}

function versionOf(secret: BitwardenSecret): string {
	const date = new Date(secret.revisionDate);
	if (Number.isNaN(date.getTime()))
		throw new BitwardenError("read secret", "invalid-response");
	return date.toISOString();
}

export function createBitwardenSecretsPort(options: {
	readonly client: BitwardenSdkClient;
	readonly binding: ParsedBitwardenBinding;
	readonly id?: string;
}): SecretsPort {
	const { client, binding } = options;

	async function call<T>(operation: string, run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (error instanceof BitwardenError) throw error;
			throw new BitwardenError(operation, "unavailable");
		}
	}

	function createdAt(secret: BitwardenSecret): number {
		const at = Date.parse(String(secret.creationDate ?? secret.revisionDate));
		if (Number.isNaN(at))
			throw new BitwardenError("read secret", "invalid-response");
		return at;
	}

	async function named(name: string): Promise<BitwardenSecret[]> {
		const key = parseBitwardenSecretName(name);
		const { data } = await call("list secrets", () =>
			client.secrets().list(binding.organizationId),
		);
		const found: BitwardenSecret[] = [];
		for (const candidate of data.filter((secret) => secret.key === key)) {
			const secret = await call("read secret", () =>
				client.secrets().get(candidate.id),
			);
			if (secret.projectId === binding.projectId) found.push(secret);
		}
		return found.sort(
			(a, b) => createdAt(a) - createdAt(b) || a.id.localeCompare(b.id),
		);
	}

	async function find(name: string): Promise<BitwardenSecret | undefined> {
		return (await named(name))[0];
	}

	function createSecret(key: string, value: string): Promise<BitwardenSecret> {
		return call("create secret", () =>
			client
				.secrets()
				.create(binding.organizationId, key, value, HOBO_MARK, [
					binding.projectId,
				]),
		);
	}

	async function access(name: string): Promise<SecretsAccessResult> {
		try {
			const secret = await find(name);
			if (secret === undefined)
				return {
					status: "denied",
					reason: "bitwarden read failed: not-found",
					code: "secret-not-found",
				};
			return {
				status: "ok",
				valueRef: bitwardenSecretRef(binding, secret.id),
				material: secret.value,
				versionId: versionOf(secret),
				source: "static-escape",
			};
		} catch (error) {
			const code = error instanceof BitwardenError ? error.code : "unavailable";
			return {
				status: "denied",
				reason: `bitwarden read failed: ${code}`,
				code: `bitwarden-${code}`,
			};
		}
	}

	function requireOwnSecrets(
		operation: string,
		secrets: readonly BitwardenSecret[],
	): void {
		const foreign = secrets.filter((secret) => !madeByHobo(secret));
		if (foreign.length === 0) return;
		const list = foreign
			.map((secret) => `"${secret.key}" (${secret.id})`)
			.join(", ");
		throw new BitwardenError(
			operation,
			"ownership-unproven",
			`Bitwarden already has these secrets without the line "${HOBO_MARK}" in their notes, so HoBo left them unchanged: ${list}. Add that line to each to hand it to HoBo, or rename it.`,
		);
	}

	return {
		id: options.id ?? `secrets:bitwarden:${binding.projectId}`,
		kind: "bitwarden",
		async put(name, value) {
			const key = parseBitwardenSecretName(name);
			const existing = await find(key);
			if (existing === undefined)
				return { versionId: versionOf(await createSecret(key, value)) };
			requireOwnSecrets("update secret", [existing]);
			const updated = await call("update secret", () =>
				client
					.secrets()
					.update(
						binding.organizationId,
						existing.id,
						key,
						value,
						existing.note,
						[binding.projectId],
					),
			);
			return { versionId: versionOf(updated) };
		},
		access,
		async proveWritable(names) {
			const existing: BitwardenSecret[] = [];
			for (const name of names) {
				const secret = await find(name);
				if (secret !== undefined) existing.push(secret);
			}
			requireOwnSecrets("check secrets", existing);
		},
		async accessVersion(name, versionId) {
			const current = await access(name);
			if (current.status === "ok" && current.versionId !== versionId)
				return {
					status: "denied",
					reason: "only the current revision is read",
					code: "secret-version-not-found",
				};
			return current;
		},
		async listVersions(name) {
			const secret = await find(name);
			return Object.freeze(secret ? [versionOf(secret)] : []);
		},
		async createOnly(name, value) {
			const key = parseBitwardenSecretName(name);
			if ((await find(key)) !== undefined) return { created: false };
			const created = await createSecret(key, value);
			let winner = await find(key);
			for (const delayMs of [50, 100]) {
				if (winner !== undefined) break;
				await delay(delayMs);
				winner = await find(key);
			}
			if (winner === undefined)
				throw new BitwardenError("create secret", "invalid-response");
			if (winner.id === created.id)
				return { created: true, versionId: versionOf(created) };
			await call("delete secret", () => client.secrets().delete([created.id]));
			return { created: false };
		},
	};
}
