import * as Alchemist from "alchemy/Alchemist";
import type * as Stack from "alchemy/Stack";
import type * as Layer from "effect/Layer";
import type { ResourceScope, Target } from "./_generated/alchemy_iac_pb.js";
import { type AlchemyCompositeGuard } from "./plan.js";
import type { FinancialExpectation, FinancialPort, HeldFinancialDecision, IacDiff, IacProgram, IacProvider, IacRoutePermit, IacRoutePort, IacRouteResolver } from "./port.js";
export type { ResourceScope, Target } from "./_generated/alchemy_iac_pb.js";
export { ResourceScopeSchema, TargetSchema, } from "./_generated/alchemy_iac_pb.js";
export type { AlchemyBindleMapping, AlchemyBindleOptions, AlchemyMappedPrimitive, AlchemyPrimitiveGraph, AlchemyPrimitiveInput, AlchemyPrimitiveMapper, AlchemyPrimitiveSupport, AlchemyRequirementsDecision, BindleForAlchemy, PrimitiveDeclaration, } from "./bindle.js";
export { describeAlchemyPrimitiveSupport, mapBindleToAlchemy, } from "./bindle.js";
export { captureAlchemyOptions } from "./input-boundary.js";
export type { AlchemyCompositeEffect, AlchemyCompositeEnvironment, AlchemyCompositeGuard, AlchemyCompositeObservation, AlchemyHistoricalResource, AlchemyHistoricalSource, } from "./plan.js";
export { AlchemyIacError, hashAlchemyPriorState } from "./plan.js";
export type { FinancialDecision, FinancialExpectation, FinancialPlan, FinancialPort, HeldFinancialDecision, IacDiff, IacDirectRouteAttempt, IacDirectRouteResult, IacDriftReport, IacProgram, IacProvider, IacRouteContext, IacRouteOperation, IacRouteOutcome, IacRoutePermit, IacRoutePort, IacRouteResolution, IacRouteResolver, UnpricedPolicyProof, UnpricedScopeProof, UnverifiedUnpricedPolicyProof, UnverifiedUnpricedScopeProof, } from "./port.js";
export type { CapturedAlchemyProgram } from "./program-boundary.js";
export { captureAlchemyProgram } from "./program-boundary.js";
export type { AlchemyPriorStateSecrets, AlchemySecretFingerprint, AlchemySecretFingerprintClaim, AlchemySecretScope, } from "./secret-fingerprint.js";
export type { AlchemySourceClaim, AlchemySourceFence, AlchemySourceRequirement, AlchemySourceResource, } from "./source-fence.js";
export { captureAlchemySourceFence, registerAlchemySource, verifyAlchemySourceFence, } from "./source-fence.js";
export { alchemyStateScopeKey } from "./state-identity.js";
export type AlchemyTargetInput = Omit<Target, "$typeName" | "resources"> & {
    readonly resources: readonly Omit<ResourceScope, "$typeName">[];
};
export declare function alchemyTarget(input: AlchemyTargetInput): Target;
export interface AlchemyStateOwnershipCheck {
    readonly phase: "plan" | "apply" | "complete" | "drift";
    readonly operation: "deploy" | "destroy";
    readonly operationGeneration?: string;
    readonly tenantId: string;
    readonly targetId: string;
    readonly sourceDigest: string;
    readonly inventoryEvidenceRef: string;
    readonly resources: readonly {
        readonly resourceId: string;
        readonly resourceType: string;
        readonly providerId: string;
        readonly providerAccountRef: string;
        readonly productId: string;
    }[];
    readonly program: {
        readonly programId: string;
        readonly deploymentId: string;
        readonly resourceId: string;
        readonly provider: string;
        readonly driver: string;
        readonly logicalStackName: string;
        readonly declarationPresence: "absent" | "present";
        readonly declarationDigest: string;
        readonly resource?: object;
    };
    readonly state: {
        readonly backendRef: string;
        readonly ownershipEpoch: string;
        readonly stackName: string;
        readonly stage: string;
        readonly scopeKey: string;
        readonly runtimeDirectory: string;
    };
}
export interface AlchemyStateOwnership {
    readonly backendRef: string;
    readonly ownershipEpoch: string;
    readonly verify: (input: AlchemyStateOwnershipCheck) => boolean | Promise<boolean>;
}
export interface AlchemyIacProviderOptions<Output, Requirements, Assessment extends object> {
    readonly stack: [Requirements] extends [never] ? Stack.ConfiguredStack<Output, never> : Requirements extends unknown ? Stack.ConfiguredStack<Output, Requirements> : never;
    readonly target: Target;
    readonly runtimeLayer: Layer.Layer<Alchemist.Services, unknown, never>;
    readonly runtimeDirectory: string;
    readonly stateOwnership: AlchemyStateOwnership;
    readonly operationTimeoutMs?: number;
    readonly financial: FinancialPort<Assessment>;
    readonly route?: IacRoutePort | undefined;
    readonly resolveRoute?: IacRouteResolver | undefined;
    readonly composite: AlchemyCompositeGuard;
}
export interface AlchemyIacProvider<Assessment extends object> extends IacProvider {
    assessPricing(program: IacProgram): Promise<Assessment & {
        diff: IacDiff;
    }>;
    applyWithAdmission(program: IacProgram, requestId?: string, expected?: FinancialExpectation, permit?: IacRoutePermit): Promise<{
        outputs: Record<string, string>;
        admission: HeldFinancialDecision;
    }>;
    destroyWithAdmission(program: IacProgram, requestId?: string, expected?: FinancialExpectation, permit?: IacRoutePermit): Promise<{
        admission: HeldFinancialDecision;
    }>;
}
export declare function createAlchemyIacProvider<Output, Requirements, Assessment extends object>(inputOptions: AlchemyIacProviderOptions<Output, Requirements, Assessment>): AlchemyIacProvider<Assessment>;
