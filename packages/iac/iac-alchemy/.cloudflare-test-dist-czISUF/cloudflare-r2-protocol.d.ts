import type { CloudflareNativeLease, CloudflareRetirement } from "./cloudflare-capacity.js";
export declare const CLOUDFLARE_R2_MAX_KEY_BYTES = 512;
export declare const CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES = 512;
export declare const CLOUDFLARE_R2_MAX_OBJECT_BYTES = 1048576;
export type CloudflareR2Operation = "read" | "write" | "delete";
export interface CloudflareR2Grant {
    readonly grantEpoch: string;
    readonly bucketEpoch: string;
}
export declare class CloudflareR2Error extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function withCloudflareR2Deadline<T>(start: () => Promise<T>, onTimeout?: () => void, onLate?: (value: T, lease: CloudflareNativeLease) => CloudflareRetirement): Promise<import("./async-boundary.js").BoundaryBox<T>>;
export declare function encodeCloudflareR2Key(key: string): string;
export declare function decodeCloudflareR2Key(input: string | null): string;
export declare function encodeCloudflareR2ContentType(value: string): string;
export declare function decodeCloudflareR2ContentType(input: string | null): string;
export declare function validCloudflareR2Digest(value: string): boolean;
export declare function cloudflareR2Digest(bytes: ArrayBuffer): Promise<string>;
export declare function readCloudflareR2Bytes(body: ReadableStream<Uint8Array> | null): Promise<ArrayBuffer>;
export declare function cloudflareR2Grant(allow: readonly string[], grantEpoch: string, bucketEpoch: string): Readonly<{
    grantEpoch: string;
    bucketEpoch: string;
    allow: readonly string[];
}>;
export declare function cloudflareR2Option(grant: CloudflareR2Grant): Readonly<{
    provider: "cloudflare";
    option: "bounded-r2";
    config: Readonly<{
        grantEpoch: string;
        bucketEpoch: string;
        runtime: "worker-js";
    }>;
}>;
