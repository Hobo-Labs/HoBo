export declare const CLOUDFLARE_KV_MAX_KEY_BYTES = 512;
export declare const CLOUDFLARE_KV_MAX_VALUE_BYTES = 1048576;
export type CloudflareKvMode = "read-only" | "write-only";
export type CloudflareKvOperation = "get" | "set" | "delete";
export interface CloudflareKvGrant {
    readonly mode: CloudflareKvMode;
    readonly grantEpoch: string;
    readonly namespaceEpoch: string;
}
export declare function cloudflareKvGrant(mode: CloudflareKvMode, grantEpoch: string, namespaceEpoch: string, input: readonly string[]): CloudflareKvGrant & {
    readonly allow: readonly string[];
};
export declare function cloudflareEventualKv(grant: CloudflareKvGrant): Readonly<{
    provider: "cloudflare";
    option: "eventual-kv";
    config: Readonly<{
        mode: CloudflareKvMode;
        grantEpoch: string;
        namespaceEpoch: string;
        consistency: "eventual";
        runtime: "worker-js";
    }>;
}>;
export declare class CloudflareKvError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function encodeCloudflareKvKey(key: string): string;
export declare function decodeCloudflareKvKey(input: string | null): string;
export declare function readCloudflareKvBytes(body: ReadableStream<Uint8Array> | null): Promise<ArrayBuffer>;
