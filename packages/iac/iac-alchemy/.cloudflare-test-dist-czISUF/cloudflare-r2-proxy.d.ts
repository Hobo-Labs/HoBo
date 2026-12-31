type NativeMetadata = {
    readonly key: string;
    readonly size: number;
    readonly httpMetadata?: {
        readonly contentType?: string;
    };
    readonly customMetadata?: Record<string, string>;
};
export interface CloudflareR2ProxyEnvironment {
    readonly HOBO_R2_ALLOW: string;
    readonly HOBO_R2_BUCKET: {
        get(key: string): Promise<(NativeMetadata & {
            readonly body: ReadableStream<Uint8Array>;
        }) | null>;
        put(key: string, value: ArrayBuffer, options: {
            readonly httpMetadata: {
                readonly contentType: string;
            };
            readonly customMetadata: Record<string, string>;
            readonly sha256: string;
        }): Promise<NativeMetadata | null>;
        delete(key: string): Promise<void>;
    };
}
export declare const cloudflareR2Proxy: {
    fetch(request: Request, environment: CloudflareR2ProxyEnvironment): Promise<Response>;
};
export default cloudflareR2Proxy;
