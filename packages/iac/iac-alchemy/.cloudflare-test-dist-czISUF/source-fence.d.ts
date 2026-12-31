export interface AlchemySourceClaim {
    readonly resourceId: string;
    readonly resourceType: string;
    readonly bindleName: string;
    readonly applicationName: string;
    readonly sourceKind: string;
    readonly sourcePath: string;
    readonly sourceDigest: string;
    readonly environmentDigest: string;
    readonly proofRef: string;
}
export type AlchemySourceRequirement = Pick<AlchemySourceClaim, "resourceId" | "resourceType" | "bindleName" | "applicationName" | "sourceKind" | "sourcePath">;
export interface AlchemySourceFence {
    readonly sourceDigest: string;
    readonly environmentDigest: string;
    readonly proofRef: string;
    readonly verify: (claim: AlchemySourceClaim) => boolean;
}
export interface AlchemySourceBinding {
    readonly claim: AlchemySourceClaim;
    readonly verify: (claim: AlchemySourceClaim) => boolean;
}
export interface AlchemySourceResource {
    readonly FQN: string;
    readonly Type: string;
}
export declare function captureAlchemySourceRequirements(input: readonly AlchemySourceRequirement[] | undefined): readonly AlchemySourceRequirement[] | undefined;
export declare function captureAlchemySourceFence(input: AlchemySourceFence | undefined): AlchemySourceFence | undefined;
export declare function verifyAlchemySourceFence(fence: AlchemySourceFence, input: AlchemySourceClaim): boolean;
export declare function registerAlchemySource(resource: AlchemySourceResource, binding: AlchemySourceBinding): void;
export declare function alchemySourceFor(resource: AlchemySourceResource): AlchemySourceBinding | undefined;
