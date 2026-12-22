import type { Offer } from "../../src/_generated/ci_pb.js";
import type { CiPolicyProvider } from "../../src/_generated/policy_pb.js";
import type {
	CiProviderContract,
	CiProviderRegistry,
} from "../../src/provider-contract.js";

const ISOLATED_WORKER_LABEL = "hobo-isolated-worker";
const LOCAL_HOST_LABEL = "hobo-local-host";
const ISOLATED_CONTAINER_PROVIDERS = new Set(["kubernetes", "hobo-box-worker"]);
const NATIVE_BACKEND_OF_PROVIDER: ReadonlyMap<string, string> = new Map([
	["azure-devops", "ado"],
	["dagger", "dagger"],
	["cloudflare", "cf"],
	["vercel", "sandbox"],
	["agent37", "gh-actions"],
	["hobo-box-worker", "isolated-container"],
]);
const EXECUTION_BACKENDS = new Set([
	"gh-actions",
	"dagger",
	"cf",
	"sandbox",
	"ado",
	"isolated-container",
]);
const KUBERNETES_NAME = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const VERCEL_LOCATIONS = new Set(["vercel", "local", "remote"]);

function backendMatchesProvider(offer: Offer): boolean {
	const native = NATIVE_BACKEND_OF_PROVIDER.get(offer.provider);
	if (native !== undefined) return offer.backend === native;
	if (offer.backend === "isolated-container")
		return ISOLATED_CONTAINER_PROVIDERS.has(offer.provider);
	if (offer.backend === "sandbox" || offer.backend === "ado") return false;
	if (offer.provider === "kubernetes")
		return (
			offer.backend === "gh-actions" && offer.runsOn !== ISOLATED_WORKER_LABEL
		);
	return true;
}

function isLocalWorkstation(offer: Offer): boolean {
	return (
		offer.backend === "gh-actions" &&
		offer.runsOn === LOCAL_HOST_LABEL &&
		offer.concurrency === 1 &&
		offer.freeMinutes === 0 &&
		offer.priceMicrosPerMinute === 0
	);
}

function isZeroPriceIsolatedContainer(offer: Offer): boolean {
	const runsOnMatchesProvider =
		offer.provider === "hobo-box-worker"
			? offer.runsOn === ISOLATED_WORKER_LABEL
			: offer.runsOn.length > 0 && offer.runsOn !== ISOLATED_WORKER_LABEL;
	return (
		runsOnMatchesProvider &&
		offer.freeMinutes === 0 &&
		offer.priceMicrosPerMinute === 0 &&
		offer.budgetMicros === 0 &&
		!offer.sandboxPricing &&
		!offer.sandboxAllowance
	);
}

function validateOffer(offer: Offer): void {
	if (!EXECUTION_BACKENDS.has(offer.backend))
		throw new Error("unsupported execution backend");
	if (!backendMatchesProvider(offer))
		throw new Error("native provider requires its matching execution backend");
	if (offer.provider === "local" && !isLocalWorkstation(offer))
		throw new Error(
			"local provider requires one zero-price gh-actions workstation on hobo-local-host without free-minute credits",
		);
	if (
		offer.backend === "isolated-container" &&
		!isZeroPriceIsolatedContainer(offer)
	)
		throw new Error(
			"isolated-container requires a zero-price hobo-box-worker or kubernetes offer without sandbox pricing",
		);
}

function isIsolatedOffer(offer: Offer | undefined): boolean {
	if (!offer) return false;
	if (offer.provider === "vercel")
		return offer.backend === "sandbox" && offer.freeMinutes === 0;
	return (
		ISOLATED_CONTAINER_PROVIDERS.has(offer.provider) &&
		offer.backend === "isolated-container" &&
		offer.freeMinutes === 0 &&
		offer.priceMicrosPerMinute === 0
	);
}

function capacityAllowed(provider: CiPolicyProvider): boolean {
	const { capacity } = provider;
	if (capacity.case === "pool")
		return provider.kind === "agent37" && provider.location === "";
	if (provider.kind === "agent37") return false;
	if (capacity.case !== undefined && provider.kind !== "kubernetes")
		return false;
	if (capacity.case === "scaleSet") {
		const scaleSet = capacity.value;
		if (
			!KUBERNETES_NAME.test(scaleSet.name) ||
			!KUBERNETES_NAME.test(scaleSet.namespace) ||
			!Number.isInteger(scaleSet.maxRunners) ||
			scaleSet.maxRunners < 1 ||
			scaleSet.maxRunners > 1000 ||
			scaleSet.minRunners > scaleSet.maxRunners
		)
			return false;
	}
	if (capacity.case === "engine" && !KUBERNETES_NAME.test(capacity.value.name))
		return false;
	return provider.kind === "vercel"
		? VERCEL_LOCATIONS.has(provider.location ?? "")
		: provider.location === "";
}

function acceptsPolicy(provider: CiPolicyProvider): boolean {
	return (
		provider.settings === undefined &&
		!(
			provider.kind === "github" &&
			provider.runsOn.trim().toLowerCase() === "ubuntu-latest"
		) &&
		!(provider.kind === "local" && provider.runsOn !== LOCAL_HOST_LABEL) &&
		capacityAllowed(provider)
	);
}

function abortsIsolatedLease(kind: string, offer: Offer | undefined): boolean {
	if (kind === "vercel" || kind === "hobo-box-worker") return true;
	return (
		kind === "kubernetes" &&
		offer?.backend === "isolated-container" &&
		offer.runsOn.length > 0 &&
		offer.runsOn !== ISOLATED_WORKER_LABEL
	);
}

function hostedRunnerContract(kind: string): CiProviderContract {
	return {
		retireIsolated: kind === "hobo-box-worker",
		settlement: kind === "vercel" ? "native" : "minutes",
		workflowBridge: (offer) => offer.backend === "gh-actions",
		isolated: isIsolatedOffer,
		abortIsolated: (offer) => abortsIsolatedLease(kind, offer),
		validateOffer,
		acceptsPolicy,
	};
}

export const HOSTED_RUNNER_PROVIDER_KINDS = [
	"github",
	"blacksmith",
	"depot",
	"warpbuild",
	"kubernetes",
	"hobo-box-worker",
	"local",
	"vercel",
	"azure-devops",
	"dagger",
	"cloudflare",
	"agent37",
] as const;

export const hostedRunnerProviders: CiProviderRegistry = new Map(
	HOSTED_RUNNER_PROVIDER_KINDS.map((kind) => [
		kind,
		hostedRunnerContract(kind),
	]),
);
