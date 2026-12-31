import { type CloudflareNativeLease, type CloudflareRetirement } from "./cloudflare-capacity.js";
type StreamFailure = "unsupported" | "invalid" | "large" | "timeout";
export declare function cancelCloudflareByteStream(body: ReadableStream<Uint8Array>, transferred?: CloudflareNativeLease): CloudflareRetirement;
export declare function readCloudflareByteStream(body: ReadableStream<Uint8Array> | null, maximum: number, allowEmptyChunks: boolean, failure: (kind: StreamFailure) => Error): Promise<ArrayBuffer>;
export {};
