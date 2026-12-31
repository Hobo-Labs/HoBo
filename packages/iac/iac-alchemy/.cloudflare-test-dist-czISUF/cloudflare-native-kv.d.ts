import type { Providers } from "@alchemy.run/cloudflare/Providers";
import * as Effect from "effect/Effect";
import type { AlchemyPrimitiveInput, AlchemyPrimitiveMapper } from "./bindle.js";
import { type CloudflareBindleMappingOptions } from "./cloudflare.js";
import { type CloudflareKvGrant } from "./cloudflare-kv-protocol.js";
import { type CloudflareBindleEntrypoint } from "./cloudflare-runtime.js";
import { type AlchemySourceRequirement } from "./source-fence.js";
export interface CloudflareKvNamespaceClaim {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly namespaceEpoch: string;
    readonly resourceId: string;
}
export interface CloudflareKvGrantClaim {
    readonly namespace: CloudflareKvNamespaceClaim;
    readonly proxyResourceId: string;
    readonly mode: CloudflareKvGrant["mode"];
    readonly grantEpoch: string;
    readonly allow: readonly string[];
}
export declare function cloudflareKvNamespaceClaim(bindleName: string, resourceName: string, namespaceEpoch: string): CloudflareKvNamespaceClaim;
export declare function cloudflareKvProxySource(bindleName: string, resourceName: string, grant: CloudflareKvGrant & {
    readonly allow: readonly string[];
}): AlchemySourceRequirement;
export declare function cloudflareNativeKvBindleMappers<Requirements>(options: CloudflareBindleMappingOptions & {
    readonly verifyNamespace: (claim: CloudflareKvNamespaceClaim) => boolean;
    readonly verifyGrant: (claim: CloudflareKvGrantClaim) => boolean;
}): {
    kv: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
    secret: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        validate(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>): void;
        build(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }): Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/SecretsStore").Secret;
            resources: import("@alchemy.run/cloudflare/SecretsStore").Secret[];
            boundDependencies: never[];
        }, never, Providers>;
        annotations: readonly [];
        bindsEntrypoint: false;
    };
    flag: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        validate(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>): void;
        build(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }): Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/Flagship").Flag;
            resources: (import("@alchemy.run/cloudflare/Flagship").Flag | import("@alchemy.run/cloudflare/Flagship").App)[];
            boundDependencies: never[];
        }, never, Providers>;
        annotations: readonly [];
        bindsEntrypoint: false;
    };
    data: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        build: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }) => Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/D1").Database;
            resources: import("@alchemy.run/cloudflare/D1").Database[];
            boundDependencies: never[];
        }, never, Providers>;
        annotations: readonly [];
        bindsEntrypoint: false;
        validate: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>) => void;
    };
    bucket: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        build: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }) => Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/R2").Bucket;
            resources: import("@alchemy.run/cloudflare/R2").Bucket[];
            boundDependencies: never[];
        }, never, Providers>;
        annotations: readonly [];
        bindsEntrypoint: false;
        validate: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>) => void;
    };
    queue: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        build: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }) => Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/Queues").Queue;
            resources: import("@alchemy.run/cloudflare/Queues").Queue[];
            boundDependencies: never[];
        }, never, Providers>;
        annotations: readonly [];
        bindsEntrypoint: false;
        validate: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>) => void;
    };
    web: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
    api: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
    service: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
};
