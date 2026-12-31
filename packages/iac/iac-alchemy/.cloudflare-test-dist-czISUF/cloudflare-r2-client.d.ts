export interface CloudflareR2Object {
    readonly name: string;
    readonly contentType: string;
    readonly digest: string;
    readonly size: number;
    readonly body: Uint8Array;
}
export interface CloudflareR2Store {
    read(name: string): Promise<CloudflareR2Object | undefined>;
    write(object: CloudflareR2Object): Promise<void>;
    delete(name: string): Promise<void>;
}
export declare function createCloudflareR2Store(service: unknown, allow: readonly string[]): CloudflareR2Store;
