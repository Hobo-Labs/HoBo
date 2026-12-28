import { createHash, timingSafeEqual } from "node:crypto";
import type { IdentityService } from "@hobo/identity-core";
import { resolveAuthContext, scopeAuthorizesCapability } from "../core/auth.js";
import { capabilityForTool } from "../core/tool-surface.js";
import type { ObservationSource } from "./_generated/cue/mcp_observations/types.js";
import { type MonitoringProfile, restrictMonitoring } from "./monitoring.js";

function sameSecret(left: string, right: string): boolean {
	const digest = (value: string) => createHash("sha256").update(value).digest();
	return timingSafeEqual(digest(left), digest(right));
}

export function createMonitoringVerifier(
	identity: IdentityService,
	binding: {
		tenant: string;
		subject: string;
		identityId: string;
		audience: string;
		profile: MonitoringProfile;
		version: string;
		cwd: string;
		camp: string;
		isCurrent: () => boolean;
		now?: () => number;
		sources?: readonly ObservationSource[];
	},
) {
	const {
		tenant,
		subject,
		identityId,
		audience,
		profile,
		version,
		cwd,
		camp,
		isCurrent,
		now = Date.now,
	} = binding;
	const cd = capabilityForTool("cd");
	const enrolled = (binding.sources ?? []).map((source) => {
		const { port, resource, verb } = capabilityForTool(source);
		return { port, resource, verbs: [verb] };
	});
	if (
		!tenant.trim() ||
		!subject.trim() ||
		!identityId.trim() ||
		!audience.trim() ||
		!version.trim()
	)
		throw new Error("Incomplete monitoring enrollment");
	return async (request: Request) => {
		try {
			if (request.signal.aborted) return;
			const header = request.headers.get("Authorization");
			if (
				!header ||
				header.length > 16384 ||
				!/^Bearer [A-Za-z0-9_.-]+$/i.test(header)
			)
				return;
			const record = identity.currentSvid(identityId);
			if (
				!record ||
				record.subject !== subject ||
				record.audience !== audience ||
				!sameSecret(record.token, header.slice(7))
			)
				return;
			const expiry = Math.floor(Date.parse(record.expiresAt) / 1000) * 1000;
			function current() {
				const time = now();
				return (
					Number.isSafeInteger(time) &&
					time >= 0 &&
					time < expiry &&
					identity.isCurrent(record, new Date(time).toISOString()) &&
					isCurrent() === true
				);
			}
			if (!current()) return;
			const result = await resolveAuthContext(identity, {
				token: record.token,
				audience,
				now: new Date(now()).toISOString(),
			});
			if (
				!result.ok ||
				result.auth.tenant !== tenant ||
				result.auth.subject !== subject ||
				request.signal.aborted ||
				!current()
			)
				return;
			const { scope } = result.auth;
			return restrictMonitoring(
				{
					...result.auth,
					scope: scopeAuthorizesCapability(scope, cd)
						? [...scope, ...enrolled]
						: scope,
				},
				{ cwd, camp, profile, version, isCurrent: current },
			);
		} catch {
			return;
		}
	};
}
