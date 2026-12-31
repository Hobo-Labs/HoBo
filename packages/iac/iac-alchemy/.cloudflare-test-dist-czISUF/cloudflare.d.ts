import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { App as FlagshipApp } from "@alchemy.run/cloudflare/Flagship/App";
import { Flag as FlagshipFlag } from "@alchemy.run/cloudflare/Flagship/Flag";
import { Namespace } from "@alchemy.run/cloudflare/KV/Namespace";
import type { Providers } from "@alchemy.run/cloudflare/Providers";
import { Queue } from "@alchemy.run/cloudflare/Queues/Queue";
import { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import { Secret } from "@alchemy.run/cloudflare/SecretsStore/Secret";
import * as Effect from "effect/Effect";
import { type AlchemyPrimitiveInput, type AlchemyPrimitiveMapper, type AlchemyPrimitiveSupport } from "./bindle.js";
import { type CloudflareFlagshipBoolean } from "./cloudflare-flagship.js";
import { type CloudflareBindleEntrypoint } from "./cloudflare-runtime.js";
import { type CloudflareSecretDefinition } from "./cloudflare-secret.js";
import { type AlchemySourceFence } from "./source-fence.js";
export interface CloudflareBindleMappingOptions {
    readonly workerModules: Readonly<Record<string, string>>;
    readonly projectRoot?: string;
    readonly sourceFence?: AlchemySourceFence;
    readonly flagshipFlags?: readonly CloudflareFlagshipBoolean[];
    readonly secrets?: readonly CloudflareSecretDefinition[];
}
export { type CloudflareFlagshipBoolean, cloudflareFlagshipResourceIds, } from "./cloudflare-flagship.js";
export { type CloudflareSecretDefinition, cloudflareSecretResourceId, } from "./cloudflare-secret.js";
export declare function cloudflareViteApp(root: string): () => never;
export type CloudflareBindleMappers<Requirements> = Readonly<Record<"api" | "bucket" | "data" | "flag" | "kv" | "queue" | "secret" | "service" | "web", AlchemyPrimitiveMapper<CloudflareBindleEntrypoint, Requirements, Providers>>>;
export interface CloudflarePrimitiveSupport extends AlchemyPrimitiveSupport {
    readonly reason: string;
}
export declare function describeCloudflarePrimitiveSupport(catalog: readonly {
    readonly factory: string;
    readonly allowVerbs: readonly string[];
}[]): CloudflarePrimitiveSupport[];
export declare function cloudflareBindleMappers<Requirements>(options: CloudflareBindleMappingOptions): {
    secret: {
        resourceTypes: string[];
        operations: never[];
        limitations: string[];
        validate(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements>): void;
        build(input: AlchemyPrimitiveInput<CloudflareBindleEntrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, import("alchemy").ResourceLike>>;
            readonly priorPrimitives?: Readonly<Record<string, import("alchemy").ResourceLike>>;
        }): Effect.Effect<{
            primary: Secret;
            resources: Secret[];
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
            primary: FlagshipFlag;
            resources: (FlagshipFlag | FlagshipApp)[];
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
            primary: Database;
            resources: Database[];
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
            primary: Bucket;
            resources: Bucket[];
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
            primary: Namespace;
            resources: Namespace[];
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
            primary: Queue;
            resources: Queue[];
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
