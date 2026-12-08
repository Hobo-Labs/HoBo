import { mapBindleToAlchemy } from "@hobo-labs/iac-alchemy";
import { createRivetBindleKvMappers } from "@hobo-labs/iac-alchemy-rivet/bindle-kv-mapper";
import { Yard as awsYard } from "@hobo-labs/yard-aws";
import { Yard as cloudflareYard } from "@hobo-labs/yard-cloudflare";
import { awsFargateContainerMappers } from "@hobo-labs/yard-aws/container";
import { cloudflareContainerMapper } from "@hobo-labs/yard-cloudflare/container-mapper";

/* oxlint-disable anti-slop/no-runtime-typeof */
if (
	![
		awsYard,
		cloudflareYard,
		mapBindleToAlchemy,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
		cloudflareContainerMapper,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
/* oxlint-enable anti-slop/no-runtime-typeof */
