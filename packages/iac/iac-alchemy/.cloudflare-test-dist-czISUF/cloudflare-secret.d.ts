import * as Redacted from "effect/Redacted";
export interface CloudflareSecretDefinition {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly accountId: string;
    readonly storeId: string;
    readonly secretName: string;
    readonly value: Redacted.Redacted<string>;
}
export declare function cloudflareSecretResourceId(bindleName: string, resourceName: string): string;
export declare function captureCloudflareSecrets(input: readonly CloudflareSecretDefinition[] | undefined): readonly CloudflareSecretDefinition[];
