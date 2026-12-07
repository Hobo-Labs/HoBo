import { createHash } from "node:crypto";
import type { BindleExternalClaim } from "@hobo/runtime-core/bindle-external-host";

export function rivetExternalEnvironmentKey(
	claim: BindleExternalClaim,
): string {
	return `HOBO_EXTERNAL_${createHash("sha256")
		.update(
			JSON.stringify([
				claim.bindleName,
				claim.applicationName,
				claim.grant.resourceName,
			]),
		)
		.digest("hex")
		.toUpperCase()}`;
}

export function verifyRivetExternalEnvironment(
	claim: BindleExternalClaim,
	environment: Readonly<Record<string, string | undefined>>,
): boolean {
	try {
		return (
			environment[rivetExternalEnvironmentKey(claim)] ===
			JSON.stringify([true, claim.endpoints])
		);
	} catch {
		return false;
	}
}
