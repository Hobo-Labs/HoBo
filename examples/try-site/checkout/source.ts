import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	AlchemySourceFence,
	AlchemySourceRequirement,
} from "@hobo/iac-alchemy";

export const checkoutFile = (name: string) =>
	realpathSync(fileURLToPath(new URL(name, import.meta.url)));

export function sourceFence(
	requirement: AlchemySourceRequirement,
	files: readonly string[],
	serializedSettings = "{}",
): AlchemySourceFence {
	const digest = () => {
		const hash = createHash("sha256");
		for (const file of files) {
			const contents = readFileSync(file);
			hash.update(String(contents.length)).update("\0").update(contents);
		}
		return `sha256:${hash.digest("hex")}`;
	};
	const sourceDigest = digest();
	const environmentDigest = `sha256:${createHash("sha256").update(serializedSettings).digest("hex")}`;
	const proofRef = `checkout:${sourceDigest.slice(7)}`;
	return {
		sourceDigest,
		environmentDigest,
		proofRef,
		verify: (claim) =>
			claim.sourcePath === requirement.sourcePath &&
			claim.sourceKind === requirement.sourceKind &&
			claim.resourceType === requirement.resourceType &&
			claim.resourceId === requirement.resourceId &&
			claim.bindleName === requirement.bindleName &&
			claim.applicationName === requirement.applicationName &&
			claim.sourceDigest === digest() &&
			claim.environmentDigest === environmentDigest &&
			claim.proofRef === proofRef,
	};
}
