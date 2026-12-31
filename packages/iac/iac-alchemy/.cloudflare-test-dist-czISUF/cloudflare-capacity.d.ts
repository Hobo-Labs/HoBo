export declare const CLOUDFLARE_NATIVE_MAX_OUTSTANDING = 128;
declare const leaseBrand: unique symbol;
export interface CloudflareNativeLease {
    readonly [leaseBrand]: true;
}
export declare function reserveCloudflareNative(): CloudflareNativeLease | undefined;
export declare function releaseCloudflareNative(lease: CloudflareNativeLease): void;
export declare function quarantineCloudflareNative(lease: CloudflareNativeLease): void;
export declare function cloudflareNativeTransferred(lease: CloudflareNativeLease): boolean;
export declare function cloudflareNativeActive(lease: CloudflareNativeLease): boolean;
export type CloudflareRetirement = "none" | "pending" | "unavailable";
export declare function cancelCloudflareNative(start: () => unknown, transferred?: CloudflareNativeLease, canRelease?: () => boolean): CloudflareRetirement;
export {};
