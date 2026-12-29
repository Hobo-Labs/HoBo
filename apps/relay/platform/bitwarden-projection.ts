import { type JsonWebKeySet, verifyJwt } from "@hobo/fleet-core/keys";
import { z } from "zod";
import { RELAY_RUNTIME_CONFIG_KEYS } from "../config/relay-runtime-config-schema.js";
import { parseRelayRuntimeConfig } from "../src/preflight.js";
import {
	type BitwardenBinding,
	bitwardenAudience,
	parseBitwardenBinding,
} from "./bitwarden-binding.js";

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
const refuse = (status: number) => new Response(null, { status, headers });
const lifetimeSeconds = 7200;
const VERCEL_JWKS = "https://oidc.vercel.com/.well-known/jwks";
const JWKS_TTL_MS = 600_000;
const JWKS_REFRESH_MS = 60_000;
const KeySet = z.object({
	keys: z.array(z.record(z.string(), z.json())).min(1).max(32),
});

async function fetchVercelJwks(): Promise<JsonWebKeySet> {
	const response = await fetch(VERCEL_JWKS, {
		headers: { accept: "application/json" },
		redirect: "error",
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) throw new Error("Vercel JWKS unavailable");
	return KeySet.parse(await response.json());
}

function cachedJwks(
	load: () => Promise<JsonWebKeySet>,
	now: () => number,
): (refresh: boolean) => Promise<JsonWebKeySet> {
	let cached: Readonly<{ keys: JsonWebKeySet; at: number }> | undefined;
	return async (refresh) => {
		const at = now();
		if (
			cached &&
			at - cached.at < JWKS_TTL_MS &&
			(!refresh || at - cached.at < JWKS_REFRESH_MS)
		)
			return cached.keys;
		cached = { keys: await load(), at };
		return cached.keys;
	};
}

function singleUse(clock: () => number) {
	const used = new Map<string, number>();
	return (id: string, expires: number) => {
		const now = clock() / 1000;
		if (expires <= now || used.has(id)) return false;
		if (used.size >= 16384) {
			for (const [key, until] of used) if (until <= now) used.delete(key);
			if (used.size >= 16384) return false;
		}
		used.set(id, expires);
		return true;
	};
}

export function createBitwardenProjection(
	options: Readonly<{
		binding: BitwardenBinding;
		deploymentId: string;
		read: () => Promise<Readonly<Record<string, string>>>;
		jwks?: () => Promise<JsonWebKeySet>;
		now?: () => number;
		signal?: AbortSignal;
	}>,
) {
	const binding = parseBitwardenBinding(JSON.stringify(options.binding));
	const { deploymentId, read, signal } = options;
	if (!binding || !/^dpl_[A-Za-z0-9]{1,100}$/u.test(deploymentId))
		throw new Error("Invalid Bitwarden projection target");
	const issuer = `https://oidc.vercel.com/${binding.vercelTeamSlug}`;
	const audience = bitwardenAudience(binding);
	const subject = [
		"owner",
		binding.vercelTeamSlug,
		"project",
		binding.vercelProjectName,
		"environment",
		binding.environment,
	].join(":");
	const now = options.now ?? Date.now;
	const keySet = cachedJwks(options.jwks ?? fetchVercelJwks, now);
	const consume = singleUse(now);
	let inFlight = 0;
	const authorize = async (token: string) => {
		const policy = {
			algorithms: ["RS256"],
			issuer,
			audience,
			now,
			requireNotBefore: true,
		} as const;
		let verified = verifyJwt(token, await keySet(false), policy);
		if (!verified.ok && verified.error.detail?.reason === "kid")
			verified = verifyJwt(token, await keySet(true), policy);
		if (!verified.ok) return;
		const p = verified.value.payload;
		const issuedAt = p.iat;
		if (
			verified.value.kid === undefined ||
			p.sub !== subject ||
			p.aud !== audience ||
			p.owner_id !== binding.vercelTeamId ||
			p.project_id !== binding.vercelProjectId ||
			p.environment !== binding.environment ||
			p.deployment_id !== deploymentId ||
			p.owner !== binding.vercelTeamSlug ||
			p.project !== binding.vercelProjectName ||
			!Number.isInteger(issuedAt) ||
			verified.value.expiresAtSeconds - Number(issuedAt) > lifetimeSeconds ||
			Number(issuedAt) > now() / 1000 ||
			now() / 1000 - Number(issuedAt) > lifetimeSeconds ||
			!z.uuidv4().safeParse(p.jti).success ||
			!consume(String(p.jti), verified.value.expiresAtSeconds)
		)
			return;
		return verified.value.expiresAtSeconds;
	};
	return async (request: Request): Promise<Response> => {
		if (
			request.method !== "GET" ||
			request.url !== audience ||
			request.body !== null
		)
			return refuse(404);
		const auth = request.headers.get("authorization");
		if (!auth || auth.length > 8192 || !auth.startsWith("Bearer "))
			return refuse(401);
		if (signal?.aborted || request.signal.aborted) return refuse(503);
		if (inFlight >= 16) return refuse(429);
		inFlight++;
		try {
			const expires = await authorize(auth.slice(7)).catch(() => undefined);
			if (!expires) return refuse(403);
			if (signal?.aborted || request.signal.aborted) return refuse(503);
			const source = await read();
			if (signal?.aborted || request.signal.aborted || now() >= expires * 1000)
				return refuse(503);
			const entries: Record<string, string> = {};
			for (const key of RELAY_RUNTIME_CONFIG_KEYS) {
				if (!Object.hasOwn(source, key)) continue;
				const value = z.string().parse(source[key]);

				entries[key] = value;
			}
			parseRelayRuntimeConfig(entries);
			return Response.json({ entries }, { headers });
		} catch {
			return refuse(503);
		} finally {
			inFlight--;
		}
	};
}
