export interface CloudflareKvProxyEnvironment {
    readonly HOBO_KV_MODE: "read-only" | "write-only";
    readonly HOBO_KV_ALLOW: "get" | "set" | "delete" | "delete,set";
    readonly HOBO_KV_NAMESPACE: {
        get(key: string, type: "stream"): Promise<ReadableStream<Uint8Array> | null>;
        put(key: string, value: ArrayBuffer): Promise<void>;
        delete(key: string): Promise<void>;
    };
}
export declare const cloudflareKvProxy: {
    fetch(request: Request, environment: CloudflareKvProxyEnvironment): Promise<Response>;
};
export default cloudflareKvProxy;
