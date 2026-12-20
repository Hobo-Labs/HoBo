import { withRegionJurisdictions } from "@hobo/core";
import { aroundEach } from "vitest";
import { AWS_REGION_JURISDICTIONS } from "./aws-regions.js";
import { GCP_REGION_JURISDICTIONS } from "./gcp-regions.js";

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
