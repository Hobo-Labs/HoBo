import { aroundEach } from "vitest";
import { withRegionJurisdictions } from "../../../packages/core/kernel/dist/index.js";
import { AWS_REGION_JURISDICTIONS } from "../../../packages/providers/cloud/aws/src/region-jurisdictions.js";
import { GCP_REGION_JURISDICTIONS } from "../../../packages/providers/cloud/gcp/src/region-jurisdictions.js";

export function useProviderRegions(): void {
	aroundEach((run) =>
		withRegionJurisdictions(
			{
				...AWS_REGION_JURISDICTIONS,
				...GCP_REGION_JURISDICTIONS,
			},
			run,
		),
	);
}
