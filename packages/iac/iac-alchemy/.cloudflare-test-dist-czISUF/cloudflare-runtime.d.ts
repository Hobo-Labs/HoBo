import type { BindleForAlchemy, PrimitiveDeclaration } from "./bindle.js";
import { type CloudflareR2Store } from "./cloudflare-r2-client.js";
import { type CloudflareR2Grant } from "./cloudflare-r2-protocol.js";
export type { CloudflareR2Object, CloudflareR2Store, } from "./cloudflare-r2-client.js";
export { CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES, CLOUDFLARE_R2_MAX_KEY_BYTES, CLOUDFLARE_R2_MAX_OBJECT_BYTES, CloudflareR2Error, type CloudflareR2Grant, cloudflareR2Digest, } from "./cloudflare-r2-protocol.js";
import { type CloudflareKvGrant, type CloudflareKvMode } from "./cloudflare-kv-protocol.js";
export { CLOUDFLARE_KV_MAX_KEY_BYTES, CLOUDFLARE_KV_MAX_VALUE_BYTES, CloudflareKvError, type CloudflareKvGrant, type CloudflareKvMode, } from "./cloudflare-kv-protocol.js";
type Json = string | number | boolean | null | Json[] | {
    readonly [key: string]: Json;
};
type FetchHandler = (request: Request) => Response | Promise<Response>;
type EntrypointResult = Json | {
    readonly [key: string]: Json | undefined;
} | FetchHandler | {
    readonly fetch: FetchHandler;
};
export interface CloudflareContextRef {
    connector(...args: never[]): object;
}
export interface CloudflareConnectorBinding {
    readonly kind: "connector";
}
export interface CloudflareBindleContext extends CloudflareContextRef {
    connector(binding: CloudflareConnectorBinding): never;
}
export type CloudflareBindleEntrypoint = (context?: CloudflareBindleContext) => EntrypointResult;
export type CloudflareBindingDescriptor = {
    readonly name: string;
    readonly env: string;
    readonly allow: readonly string[];
} & ({
    readonly kind: "service";
} | {
    readonly kind: "kv";
    readonly mode: CloudflareKvMode;
    readonly grantEpoch: string;
    readonly namespaceEpoch: string;
} | {
    readonly kind: "r2";
    readonly grantEpoch: string;
    readonly bucketEpoch: string;
});
export interface CloudflareWorkerDescription {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly entrypoint: CloudflareBindleEntrypoint;
    readonly bindings: readonly CloudflareBindingDescriptor[];
}
export interface CloudflareWorker {
    fetch(request: Request, environment: CloudflareEnvironment): Promise<Response>;
}
export interface CloudflareService {
    fetch(request: Request): Promise<Response>;
}
export interface CloudflareResources {
    service(name: string): CloudflareService;
    kv(name: string): CloudflareKvStore;
    bucket(name: string): CloudflareR2Store;
}
export interface CloudflareKvStore {
    get(key: string): Promise<Uint8Array | undefined>;
    exists(key: string): Promise<boolean>;
    set(entry: {
        readonly key: string;
        readonly value: Uint8Array;
    }): Promise<void>;
    delete(key: string): Promise<void>;
}
export declare function withCloudflareR2<Requirements>(bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>, grants: Readonly<Record<string, CloudflareR2Grant>>): BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>;
export declare function withCloudflareEventualKv<Requirements>(bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>, modes: Readonly<Record<string, CloudflareKvGrant>>): BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>;
export type CloudflareEnvironment = Readonly<Record<string, unknown>>;
export declare function cloudflareBindings(context?: CloudflareContextRef): CloudflareResources;
export declare function cloudflareKvConfiguration(declaration: PrimitiveDeclaration): {
    readonly mode: CloudflareKvMode;
    readonly grantEpoch: string;
    readonly namespaceEpoch: string;
    readonly allow: readonly string[];
};
export declare function cloudflareR2Configuration(declaration: PrimitiveDeclaration): Readonly<{
    grantEpoch: string;
    bucketEpoch: string;
    allow: readonly string[];
}>;
export declare function cloudflareDependencyBindings(declarations: Readonly<Record<string, PrimitiveDeclaration>>): readonly CloudflareBindingDescriptor[];
export declare function validateCloudflareHttpAnnotations(declaration: PrimitiveDeclaration): void;
export declare function bindleCloudflareWorker<Requirements>(bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>, resourceName: string): CloudflareWorker;
export declare function inspectCloudflareWorker(value: CloudflareWorker): CloudflareWorkerDescription | undefined;
