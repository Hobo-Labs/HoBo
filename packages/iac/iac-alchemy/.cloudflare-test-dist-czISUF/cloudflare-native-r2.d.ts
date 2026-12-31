import type { Providers } from "@alchemy.run/cloudflare/Providers";
import * as Effect from "effect/Effect";
import type { AlchemyPrimitiveInput, AlchemyPrimitiveMapper } from "./bindle.js";
import { type CloudflareBindleMappingOptions } from "./cloudflare.js";
import { type CloudflareKvGrantClaim, type CloudflareKvNamespaceClaim } from "./cloudflare-native-kv.js";
import { type CloudflareR2Grant } from "./cloudflare-r2-protocol.js";
import { type CloudflareBindleEntrypoint } from "./cloudflare-runtime.js";
import { type AlchemySourceRequirement } from "./source-fence.js";
export interface CloudflareR2BucketClaim {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly bucketEpoch: string;
    readonly resourceId: string;
    readonly legacyResourceId: string;
}
export interface CloudflareR2GrantClaim {
    readonly bucket: CloudflareR2BucketClaim;
    readonly proxyResourceId: string;
    readonly grantEpoch: string;
    readonly allow: readonly string[];
}
export declare function cloudflareR2BucketClaim(bindleName: string, resourceName: string, bucketEpoch: string): CloudflareR2BucketClaim;
export declare function cloudflareR2ProxySource(bindleName: string, resourceName: string, grant: CloudflareR2Grant & {
    readonly allow: readonly string[];
}): AlchemySourceRequirement;
export declare function cloudflareNativeR2BindleMappers<Requirements>(options: CloudflareBindleMappingOptions & {
    readonly verifyBucket: (claim: CloudflareR2BucketClaim) => boolean;
    readonly verifyGrant: (claim: CloudflareR2GrantClaim) => boolean;
    readonly kv?: {
        readonly verifyNamespace: (claim: CloudflareKvNamespaceClaim) => boolean;
        readonly verifyGrant: (claim: CloudflareKvGrantClaim) => boolean;
    };
}): {
    bucket: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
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
    kv: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        build: (input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }) => Effect.Effect<{
            primary: import("@alchemy.run/cloudflare/KV").Namespace;
            resources: import("@alchemy.run/cloudflare/KV").Namespace[];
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
} | {
    bucket: AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>;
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
