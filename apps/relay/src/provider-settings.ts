import { createHash, randomUUID } from "node:crypto";
import type { ProviderSettingsStore } from "@hobo/ci-gh-actions";
import {
	classifyBlobWriteError,
	type VercelBlobSdk,
	vercelBlobSdk,
} from "@hobo/data-vercel-blob";
import { z } from "zod";

const Snapshot = z
	.object({
		writeId: z.uuid().optional(),
		settings: z.string(),
		previous: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.nullable(),
	})
	.strict();
const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");

function decode(raw: string) {
	return Snapshot.parse(JSON.parse(raw));
}

export function providerSettingsBlob(
	storeId: string,
	origin: string,
	sdk: VercelBlobSdk = vercelBlobSdk,
): ProviderSettingsStore & {
	history(accountId: string): AsyncGenerator<string>;
} {
	const path = (accountId: string) =>
		"hobo/provider-settings/v1/" +
		digest(JSON.stringify([origin, accountId])) +
		".json";
	const options = {
		access: "private",
		storeId,
		contentType: "application/json",
		addRandomSuffix: false,
	} as const;
	async function load(key: string) {
		const result = await sdk.get(key, {
			access: "private",
			storeId,
			useCache: false,
		});
		if (result === null) return undefined;
		if (!result.stream) throw new Error("provider settings unavailable");
		return {
			raw: await new Response(result.stream).text(),
			version: result.blob.etag,
		};
	}
	async function archive(key: string, raw: string) {
		try {
			await sdk.put(key, raw, { ...options, allowOverwrite: false });
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!classifyBlobWriteError(error) ||
				(await load(key))?.raw !== raw
			)
				throw error;
		}
	}
	return {
		async read(accountId) {
			const current = await load(path(accountId));
			if (!current) return undefined;
			return { body: decode(current.raw).settings, version: current.version };
		},
		async *history(accountId) {
			const key = path(accountId);
			let current = await load(key);
			while (current) {
				const { settings, previous } = decode(current.raw);
				yield settings;
				if (!previous) return;
				current = await load(`${key}.${previous}`);
				if (!current || digest(current.raw) !== previous)
					throw new Error("provider settings history unavailable");
			}
		},
		async write(accountId, body, version) {
			const key = path(accountId);
			let previous = null;
			if (version !== undefined) {
				const current = await load(key);
				if (!current || current.version !== version) return false;
				previous = digest(current.raw);
				await archive(`${key}.${previous}`, current.raw);
			}
			const raw = JSON.stringify({
				writeId: randomUUID(),
				settings: body,
				previous,
			});
			try {
				await sdk.put(key, raw, {
					...options,
					...(version === undefined
						? { allowOverwrite: false }
						: { ifMatch: version }),
				});
				return true;
			} catch (error) {
				if (error instanceof Error && classifyBlobWriteError(error))
					return (await load(key))?.raw === raw;
				throw error;
			}
		},
	};
}
