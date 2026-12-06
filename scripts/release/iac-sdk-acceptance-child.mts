import { mapBindleToAlchemy } from "@hobo-labs/iac-alchemy";
import { createRivetBindleKvMappers } from "@hobo-labs/iac-alchemy-rivet/bindle-kv-mapper";
import { awsFargateContainerMappers } from "@hobo-labs/yard-aws/container";
import { cloudflareContainerMapper } from "@hobo-labs/yard-cloudflare/container-mapper";

if (
	![
		mapBindleToAlchemy,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
		cloudflareContainerMapper,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
