import { mapBindleToAlchemy } from "@hobo-labs/iac-alchemy";
import { existingExternalConnection } from "@hobo-labs/iac-alchemy/existing-connection";
import { createRivetBindleKvMappers } from "@hobo-labs/iac-alchemy-rivet/bindle-kv-mapper";
import { Yard as awsYard } from "@hobo-labs/yard-aws";
import { awsFargateContainerMappers } from "@hobo-labs/yard-aws/container";
import { Yard as cloudflareYard } from "@hobo-labs/yard-cloudflare";
import { cloudflareContainerMapper } from "@hobo-labs/yard-cloudflare/container-mapper";
import { describeCloudflarePrimitiveSupport } from "@hobo-labs/yard-cloudflare/mappers";

/* oxlint-disable anti-slop/no-runtime-typeof */
if (
	![
		awsYard,
		cloudflareYard,
		mapBindleToAlchemy,
		existingExternalConnection,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
		cloudflareContainerMapper,
		describeCloudflarePrimitiveSupport,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
/* oxlint-enable anti-slop/no-runtime-typeof */

const [container, external] = describeCloudflarePrimitiveSupport([
	{ factory: "container", allowVerbs: [] },
	{ factory: "external", allowVerbs: [] },
]);
if (
	container?.status !== "unsupported" ||
	!container.reason.includes("@hobo-labs/yard-cloudflare/container-mapper") ||
	external?.status !== "unsupported" ||
	!external.reason.includes("@hobo-labs/iac-alchemy/existing-connection")
)
	throw new Error("Staged IaC SDK support discovery is incomplete");
