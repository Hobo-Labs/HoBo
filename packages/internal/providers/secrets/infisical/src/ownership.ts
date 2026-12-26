import type { InfisicalMetadata } from "./_generated/adapter_infisical_pb.js";
import { parseInfisicalIdentityId } from "./binding.js";
import { InfisicalError } from "./errors.js";

declare const ownedBrand: unique symbol;

export type OwnedIdentity = string & {
	readonly [ownedBrand]: "OwnedIdentity";
};

export const HOBO_MARK = Object.freeze({ key: "managed-by", value: "hobo" });
export const HOBO_MARK_TEXT = `${HOBO_MARK.key}=${HOBO_MARK.value}`;

type Metadata = readonly Pick<InfisicalMetadata, "key" | "value">[];

export function carriesMark(metadata: Metadata): boolean {
	return metadata.some(
		(entry) => entry.key === HOBO_MARK.key && entry.value === HOBO_MARK.value,
	);
}

export function requireOwnSecrets(
	operation: string,
	found: Readonly<{ unmarked: readonly string[]; hidden: readonly string[] }>,
): void {
	const { unmarked, hidden } = found;
	if (unmarked.length === 0 && hidden.length === 0) return;
	const detail = [
		...(unmarked.length === 0
			? []
			: [
					`Infisical already has these entries without the metadata ${HOBO_MARK_TEXT}, so HoBo did not make them and left them unchanged: ${unmarked.join(", ")}. Add the metadata ${HOBO_MARK_TEXT} to each to hand it over to HoBo, or rename it.`,
				]),
		...(hidden.length === 0
			? []
			: [
					`This identity may not see whether HoBo made these entries, so HoBo left them unchanged: ${hidden.join(", ")}. Grant the identity Describe Secret on this path, or rename them.`,
				]),
	].join(" ");
	throw new InfisicalError(operation, "ownership-unproven", {
		...(unmarked.length === 0 ? { status: 403 } : undefined),
		detail,
	});
}

export function descriptionCarriesMark(
	description: string | null | undefined,
): boolean {
	return (description ?? "").split(/\s+/u).includes(HOBO_MARK_TEXT);
}

export function requireMarkedProject(
	slug: string,
	projectId: string,
	description: string,
): void {
	if (!descriptionCarriesMark(description))
		throw new InfisicalError("find project", "ownership-unproven", {
			detail: `Infisical already has a project ${slug} (${projectId}) without ${HOBO_MARK_TEXT} in its description, so HoBo did not make it and left it unchanged. Add ${HOBO_MARK_TEXT} to its description to hand it over to HoBo, rename it and change its slug, or pass its id.`,
		});
}

export function requireMarkedIdentity(
	identity: Readonly<{ id: string; name: string }>,
	metadata: Metadata,
): OwnedIdentity {
	if (!carriesMark(metadata))
		throw new InfisicalError("find identity", "ownership-unproven", {
			detail: `Infisical already has a machine identity ${identity.name} (${identity.id}) without the metadata ${HOBO_MARK_TEXT}, so HoBo did not make it and left it unchanged. Add the metadata ${HOBO_MARK_TEXT} to hand it over to HoBo, rename it, or pass its id.`,
		});
	return recordedIdentity(identity.id);
}

function isIdentityId(identityId: string): identityId is OwnedIdentity {
	return parseInfisicalIdentityId(identityId) === identityId;
}

export function recordedIdentity(identityId: string): OwnedIdentity {
	if (!isIdentityId(identityId))
		throw new InfisicalError("read identity id", "invalid-input");
	return identityId;
}
