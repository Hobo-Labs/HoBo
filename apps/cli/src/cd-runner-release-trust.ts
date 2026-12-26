import {
	parseSignedReleasePolicy,
	SIGSTORE_PUBLIC_GOOD_SEED,
	type SignedReleasePolicy,
} from "@hobo/cd-core/provenance";

const RELEASE_WORKFLOW =
	"https://github.com/Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main";

export const RUNNER_RELEASE_TRUST: SignedReleasePolicy =
	parseSignedReleasePolicy({
		builderIds: [RELEASE_WORKFLOW],
		signerIdentities: [RELEASE_WORKFLOW],
		sigstore: {
			trustedRoot: SIGSTORE_PUBLIC_GOOD_SEED,
			issuers: ["https://token.actions.githubusercontent.com"],
		},
	});
