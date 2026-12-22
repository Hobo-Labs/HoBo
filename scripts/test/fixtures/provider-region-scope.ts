import { withRegionJurisdictions } from "@hobo/core";
import { aroundEach } from "vitest";
import { AWS_REGION_JURISDICTIONS } from "#hobo/cloud-catalog/aws-regions";
import { GCP_REGION_JURISDICTIONS } from "#hobo/cloud-catalog/gcp-regions";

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
