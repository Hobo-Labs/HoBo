import type {
	ArtifactRef,
	DiscoveredArtifactRecord,
	SubscriptionRecord,
} from "../_generated/cd_pb.js";
import type { CdContext, Outcome, SubscriptionDriver } from "../ports.js";

export type AttestationMaterial = Readonly<{
	statement: Uint8Array;
	/** Sigstore bundle bytes, when the attestation is a bundle. */
	bundle?: Uint8Array;
	subjects?: readonly ArtifactRef[];
}>;

export interface AttestingDriver extends SubscriptionDriver {
	attestations(
		input: Readonly<{
			subscription: SubscriptionRecord;
			artifact: DiscoveredArtifactRecord;
			signal: AbortSignal;
		}>,
		ctx: CdContext,
	): Promise<Outcome<readonly AttestationMaterial[]>>;
}

export function isAttestingDriver(
	driver: SubscriptionDriver,
): driver is AttestingDriver {
	return "attestations" in driver;
}
