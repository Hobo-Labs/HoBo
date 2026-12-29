import { randomUUID } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { RELAY_RUNTIME_CONFIG_KEYS } from "../config/relay-runtime-config-schema.js";
import { readBoundedJsonResponse } from "../src/ship/bounded-json-response.js";
import {
	type BitwardenBinding,
	bitwardenAudience,
} from "./bitwarden-binding.js";

const document = z.strictObject({
	entries: z.record(
		z.string().refine((key) => RELAY_RUNTIME_CONFIG_KEYS.includes(key)),
		z.string().max(131072),
	),
});
export class ProjectionError extends Error {
	constructor(readonly denied: boolean) {
		super(
			denied
				? "Bitwarden relay projection denied"
				: "Bitwarden relay projection unavailable",
		);
	}
}

export type WorkloadJwt = (options: {
	audience: string;
	skipCache: true;
	jti: string;
}) => Promise<string>;

export function bitwardenSource(
	binding: BitwardenBinding,
	options: { workloadJwt?: WorkloadJwt; fetch?: typeof fetch },
) {
	const audience = bitwardenAudience(binding);
	return Object.freeze({
		kind: "bitwarden-oidc" as const,
		async read() {
			const mint = options.workloadJwt ?? getVercelOidcToken;
			const signal = AbortSignal.timeout(25_000);
			const request = async () => {
				if (signal.aborted) throw new ProjectionError(false);
				const jwt = await mint({
					audience,
					skipCache: true,
					jti: randomUUID(),
				}).catch(() => {
					throw new ProjectionError(true);
				});
				if (signal.aborted) throw new ProjectionError(false);
				if (!jwt) throw new ProjectionError(true);
				return (options.fetch ?? fetch)(audience, {
					method: "GET",
					headers: {
						Authorization: `Bearer ${jwt}`,
						Accept: "application/json",
					},
					cache: "no-store",
					redirect: "error",
					credentials: "omit",
					signal,
				});
			};
			const project = async () => {
				let response = await request();
				if (
					response.status === 503 &&
					!response.redirected &&
					response.headers.get("HoBo-Reader") === "resumed"
				) {
					await response.body?.cancel().catch(() => {});
					response = await request();
				}
				if (
					response.status !== 200 ||
					response.redirected ||
					response.headers.get("content-type")?.split(";")[0] !==
						"application/json"
				) {
					await response.body?.cancel().catch(() => {});
					throw new ProjectionError(
						response.status === 403 || response.status === 401,
					);
				}
				return document.parse(await readBoundedJsonResponse(response)).entries;
			};
			const listener = new AbortController();
			const timeout = new Promise<never>((_, reject) => {
				signal.addEventListener(
					"abort",
					() => reject(new ProjectionError(false)),
					{ once: true, signal: listener.signal },
				);
			});
			try {
				return await Promise.race([project(), timeout]);
			} catch (error) {
				throw error instanceof ProjectionError
					? error
					: new ProjectionError(false);
			} finally {
				listener.abort();
			}
		},
	});
}
