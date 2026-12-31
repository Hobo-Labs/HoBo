import { type KeyObject } from "node:crypto";
export interface AlchemySecretScope {
    readonly tenantId: string;
    readonly targetId: string;
    readonly stackName: string;
    readonly stage: string;
}
export interface AlchemySecretFingerprint {
    readonly key: KeyObject;
    readonly epoch: string;
    readonly proofRef: string;
    readonly verify: (claim: AlchemySecretFingerprintClaim) => boolean;
}
export interface AlchemySecretFingerprintClaim extends AlchemySecretScope {
    readonly key: KeyObject;
    readonly epoch: string;
    readonly proofRef: string;
    readonly domain: "plan" | "prior-state" | "deletion-properties";
    readonly resourceId: string;
    readonly resourceType: string;
}
export interface AlchemyPriorStateSecrets {
    readonly scope: AlchemySecretScope;
    readonly fingerprint: AlchemySecretFingerprint;
    readonly resourceId: string;
    readonly resourceType: string;
}
export interface CapturedAlchemySecrets {
    readonly scope: AlchemySecretScope;
    readonly fingerprint: AlchemySecretFingerprint;
    readonly domain: "plan" | "prior-state" | "deletion-properties";
    readonly resourceId: string;
    readonly resourceType: string;
}
export declare function captureAlchemySecretFingerprint(input: unknown): AlchemySecretFingerprint;
export declare function captureAlchemySecretScope(input: unknown): AlchemySecretScope;
export declare function captureAlchemySecrets(input: AlchemyPriorStateSecrets): CapturedAlchemySecrets;
export declare function captureAlchemyPlanSecrets(scope: AlchemySecretScope, fingerprint: AlchemySecretFingerprint): CapturedAlchemySecrets;
export declare function secretResourceDomain(context: CapturedAlchemySecrets | undefined, domain: "prior-state" | "deletion-properties", resourceId: string, resourceType: string): CapturedAlchemySecrets | undefined;
export declare function verifyAlchemySecrets(context: CapturedAlchemySecrets): boolean;
export declare function isAlchemyRedacted(value: object): boolean;
export declare function fingerprintAlchemyRedacted(value: object, context: CapturedAlchemySecrets, path: readonly (string | number)[]): string;
