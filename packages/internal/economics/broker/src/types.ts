import {
	DELIVERY_RECONCILER_MODES,
	type DeliveryReconcilerMode,
	type DeliveryPolicy as KernelDeliveryPolicy,
	type DeliveryPublisher as KernelDeliveryPublisher,
} from "@hobo/core";
import type {
	GuestResolutionEvidence,
	GuestResolutionInput,
} from "./guest-evidence.js";
import type { OfferConsent } from "./offer-consent.js";

export const BROKER_SCHEMA_VERSION = "hobo.broker/v1";

export const SCOPE_KINDS = ["bindle", "camp", "yard", "junction"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const PLACEMENT_OBJECTIVES = ["min-cost", "pinned"] as const;
export type PlacementObjective = (typeof PLACEMENT_OBJECTIVES)[number];

export type ConnectorKind = string;

export const REJECTION_PLANES = [
	"policy",
	"contracts",
	"billing",
	"placement",
	"connectors",
	"residency",
] as const;
export type RejectionPlane = (typeof REJECTION_PLANES)[number];

export const SCALE_DIRECTIONS = ["up", "down", "zero"] as const;
export type ScaleDirection = (typeof SCALE_DIRECTIONS)[number];

export const RECONCILER_MODES = DELIVERY_RECONCILER_MODES;
export type ReconcilerModeName = DeliveryReconcilerMode;

export type DeliveryRouteLabel = "in-proc" | "agent" | `publisher:${string}`;

// domain-view:
export type PolicyHash = string & { readonly __brand: "PolicyHash" };

// domain-view:
export interface PlacementPolicy {
	id: string;
	scopeKind: ScopeKind;
	objective: PlacementObjective;
	pinnedProviderId?: string;
	allowedProviders: readonly string[];
	deniedProviders: readonly string[];
	allowedRegions: readonly string[];
	requireExplicitCamps: boolean;
}

// domain-view:
export interface BillingPolicy {
	quota: string;
	quotaUsed: number;
	quotaLimit: number;
	budgetUsd: number;
	spendCapUsd: number;
	budgetUnlimited?: boolean;
	spendCapUnlimited?: boolean;
}

// domain-view:
export type DeliveryPublisher = KernelDeliveryPublisher;

// domain-view:
export type DeliveryPolicy = KernelDeliveryPolicy;

// domain-view:
export interface ConnectorConfig {
	id: string;
	kind: ConnectorKind;
	displayName: string;
	settings: Readonly<Record<string, string>>;
	credentialRef?: string;
	enabled: boolean;
}

// domain-view:
export interface BrokerPolicySet {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	brokerId: string;
	placementPolicies: readonly PlacementPolicy[];
	billing: BillingPolicy;
	delivery: DeliveryPolicy;
	requiredConnectorKinds: readonly ConnectorKind[];
}

// domain-view:
export interface TopologyScope {
	bindleId: string;
	campId?: string;
	yardId?: string;
	junctionId?: string;
}

// domain-view:
export interface ResourceRequirement {
	resourceId: string;
	port: string;
	features: readonly string[];
	region?: string;
}

// domain-view:
export interface BrokerRequest {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	scope: TopologyScope;
	requirements: readonly ResourceRequirement[];
	spendEstimateUsd: number;
	guest?: GuestResolutionInput;
	consent?: OfferConsent;
}

// domain-view:
export interface PlacementDecision {
	resourceId: string;
	providerId: string;
	definitionId: string;
	region: string;
	sku: string;
	unit: string;
	marginalPrice: string;
	pricingStatus: "unknown" | "estimate" | "verified-zero";
}

// domain-view:
export interface ResolutionReceipt {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	brokerId: string;
	catalogHash: string;
	policyHash: PolicyHash;
	placementPolicyId: string;
	placements: readonly PlacementDecision[];
	stationId: string;
	railHash: string;
	guest?: GuestResolutionEvidence;
	quoteHash?: string;
	pricingBindingDigest?: string;
	authorizedUsd?: number;
	consent?: OfferConsent;
}

// domain-view:
export interface RejectionReason {
	plane: RejectionPlane;
	code: string;
	message: string;
}

// domain-view:
export interface ResolutionRejection {
	schemaVersion: typeof BROKER_SCHEMA_VERSION;
	requestId: string;
	brokerId: string;
	policyHash: PolicyHash;
	reasons: readonly RejectionReason[];
	stationId: string;
	railHash: string;
}

// domain-view:
export interface ScaleDirective {
	resourceId: string;
	direction: ScaleDirection;
	replicas: number;
}

export interface BrokerCatalogDefinition {
	id: string;
	providerId: string;
	port: string;
	features: readonly string[];
	regions: readonly string[];
	cost: {
		sku: string;
		unit: string;
		marginalPrice: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
	satisfies(req: { port: string; features?: string[] }): {
		kind: string;
		missing?: string[];
	};
}

export interface BrokerCatalog {
	catalogHash: string;
	definitions(): BrokerCatalogDefinition[];
}
