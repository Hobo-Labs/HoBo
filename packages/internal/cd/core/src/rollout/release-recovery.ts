import type { ReleaseRetention } from "../artifacts/release-retention.js";
import type { Digest } from "../ports.js";

export type RecoveryCandidate = Readonly<{
	tenant: string;
	targetId: Digest;
	revision: string;
	healthyAt: number;
	signerValid: boolean;
	healthProof: Digest;
	subject:
		| Readonly<{ kind: "content"; digest: Digest; retained: ReleaseRetention }>
		| Readonly<{
				kind: "revision";
				revision: string;
				immutable: boolean;
				availableUntil: number;
		  }>;
}>;
