import type { StackPlan } from "alchemy/Alchemist";
import type { Target } from "./_generated/alchemy_iac_pb.js";
import type { FinancialDecision } from "./port.js";
import { type AlchemyPriorStateSecrets, type AlchemySecretFingerprint } from "./secret-fingerprint.js";
import { type AlchemySourceClaim, type AlchemySourceRequirement } from "./source-fence.js";
export interface AlchemyCompositeGuard {
    readonly proofRef: string;
    readonly environmentDigest: string;
    readonly verifyEnvironment: (input: AlchemyCompositeEnvironment) => boolean;
    readonly verifyPlan: (input: AlchemyCompositeObservation) => boolean;
    readonly sourceRequirements: readonly AlchemySourceRequirement[];
    readonly secretFingerprint?: AlchemySecretFingerprint;
}
export interface AlchemyCompositeEnvironment {
    readonly phase: "plan" | "apply";
    readonly operation: "deploy" | "destroy";
    readonly targetId: string;
    readonly tenantId: string;
    readonly stackName: string;
    readonly stage: string;
    readonly programResourceId: string;
    readonly sourceDigest: string;
    readonly environmentDigest: string;
    readonly proofRef: string;
    readonly inventoryEvidenceRef: string;
    readonly sourceRequirements: readonly AlchemySourceRequirement[];
    readonly scope: readonly {
        readonly resourceId: string;
        readonly resourceType: string;
        readonly providerId: string;
        readonly providerAccountRef: string;
        readonly productId: string;
    }[];
}
export interface AlchemyCompositeEffect {
    readonly kind: "action" | "expression" | "command";
    readonly type: string;
    readonly fingerprint: string;
}
export interface AlchemyCompositeObservation extends Omit<AlchemyCompositeEnvironment, "phase"> {
    readonly structuralDigest: string;
    readonly effects: readonly AlchemyCompositeEffect[];
    readonly sourceClaims: readonly AlchemySourceClaim[];
    readonly historicalSources: readonly AlchemyHistoricalSource[];
    readonly historicalResources: readonly AlchemyHistoricalResource[];
}
export interface AlchemyHistoricalSource {
    readonly resourceId: string;
    readonly resourceType: string;
    readonly priorStateDigest: string;
}
export interface AlchemyHistoricalResource {
    readonly resourceId: string;
    readonly resourceType: string;
    readonly priorResourceType: string;
    readonly action: "create" | "update" | "adopted" | "replace" | "noop" | "delete" | "orphaned";
    readonly priorStateDigest: string;
    readonly renamedFrom: readonly string[];
}
export declare class AlchemyIacError extends Error {
    readonly code: string;
    readonly admission?: FinancialDecision | undefined;
    readonly reservationId?: string | undefined;
    readonly requiresReconciliation: boolean;
    readonly executionOutcome: "not-started" | "unknown" | "completed";
    constructor(code: string, message: string, admission?: FinancialDecision | undefined, reservationId?: string | undefined);
}
export declare function digestData(value: unknown): string;
export declare function hashAlchemyPriorState(value: unknown, input?: AlchemyPriorStateSecrets): string;
interface InspectedAlchemyPlan {
    digest: string;
    changes: number;
    hasSourceClaims: boolean;
    revalidateSources(): boolean;
}
export declare function verifyCompositeEnvironment(guard: AlchemyCompositeGuard, target: Target, phase: AlchemyCompositeEnvironment["phase"], operation: AlchemyCompositeEnvironment["operation"]): void;
export declare function inspectAlchemyPlan(plan: StackPlan, target: Target, guard?: AlchemyCompositeGuard): InspectedAlchemyPlan;
export declare function reinspectAlchemyPlan(plan: StackPlan, target: Target, guard: AlchemyCompositeGuard): string;
export declare function captureAlchemyInspection(plan: StackPlan, target: Target, guard: AlchemyCompositeGuard): {
    readonly ok: false;
    readonly code: string;
} | {
    readonly ok: true;
    readonly value: InspectedAlchemyPlan;
};
export declare function captureAlchemyReinspection(plan: StackPlan, target: Target, guard: AlchemyCompositeGuard): {
    readonly ok: false;
    readonly code: string;
} | {
    readonly ok: true;
    readonly value: string;
};
export {};
