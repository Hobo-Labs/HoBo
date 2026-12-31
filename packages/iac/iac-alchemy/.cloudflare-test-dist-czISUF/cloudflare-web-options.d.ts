import { type CloudflareNativeLease, type CloudflareRetirement } from "./cloudflare-capacity.js";
export declare function cloudflareNonThenable<T extends object>(value: T): T;
export declare function cloudflareProtectResponse(value: unknown): value is Response;
export declare function cloudflareResponseStatus(value: Response): number;
export declare function cloudflareResponseBody(value: Response): ReadableStream<Uint8Array> | null;
export declare function cloudflareResponseHeader(value: Response, name: string): string | null;
export declare function cloudflareRequestUrl(value: Request): string;
export declare function cloudflareRequestMethod(value: Request): string;
export declare function cloudflareRequestHeader(value: Request, name: string): string | null;
export declare function cloudflareRequestBody(value: Request): ReadableStream<Uint8Array> | null;
export declare function cloudflareRequestBodyUsed(value: Request): boolean;
export declare function cloudflareAbortSignal(value: AbortController): AbortSignal;
export declare function cloudflareDiscardResponse(value: unknown, transferred?: CloudflareNativeLease): CloudflareRetirement;
export declare function cloudflareHeaders(name: string, value: string): Record<string, string>;
export declare function cloudflareResponseInit(status: number, headers?: HeadersInit): ResponseInit;
export declare function cloudflareResponse(body: BodyInit | null, status: number, headers?: HeadersInit): Response;
export declare function cloudflareRequestInit(headers: HeadersInit, signal: AbortSignal, body?: BodyInit): RequestInit;
export declare function cloudflareR2PutOptions(contentType: string, sha256: string): {
    readonly httpMetadata: {
        readonly contentType: string;
    };
    readonly customMetadata: Record<string, string>;
    readonly sha256: string;
};
export declare function cloudflareR2ReadResult(name: string, contentType: string, size: number, digest: string, body: Uint8Array): Readonly<{
    name: string;
    contentType: string;
    size: number;
    digest: string;
    body: Uint8Array;
}>;
export declare const cloudflareByobOptions: Readonly<{
    mode: "byob";
}>;
