import type { IacFinancialExpectation } from "@hobo-labs/economics-broker";
import type {
	IacRoutingExpectation,
	UnpricedIacExpectation,
} from "@hobo-labs/economics-dispatcher";
import type { FinancialExpectation } from "@hobo-labs/iac-alchemy";
import { mapBindleToAlchemy } from "@hobo-labs/iac-alchemy";
import { createRivetBindleKvMappers } from "@hobo-labs/iac-alchemy-rivet/bindle-kv-mapper";
import { Yard as awsYard } from "@hobo-labs/yard-aws";
import { awsFargateContainerMappers } from "@hobo-labs/yard-aws/container";
import { Yard as cloudflareYard } from "@hobo-labs/yard-cloudflare";

type Assert<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;
export type PricedSelectionPassesToProvider = Assert<
	Assignable<IacRoutingExpectation, FinancialExpectation>
>;
export type UnpricedSelectionPassesToProvider = Assert<
	Assignable<UnpricedIacExpectation, FinancialExpectation>
>;
export type ProviderSelectionPassesToBroker = Assert<
	Assignable<FinancialExpectation, IacFinancialExpectation>
>;
export type PricedSelectionRequiresMode = Assert<
	Assignable<
		Omit<IacRoutingExpectation, "kind">,
		FinancialExpectation
	> extends false
		? true
		: false
>;

/* oxlint-disable anti-slop/no-runtime-typeof */
if (
	![
		awsYard,
		cloudflareYard,
		mapBindleToAlchemy,
		createRivetBindleKvMappers,
		awsFargateContainerMappers,
	].every((value) => typeof value === "function")
)
	throw new Error("Staged IaC SDK exports are unavailable");
/* oxlint-enable anti-slop/no-runtime-typeof */
