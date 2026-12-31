import { type BoundaryBox } from "./async-boundary.js";
import { type CloudflareNativeLease, type CloudflareRetirement } from "./cloudflare-capacity.js";
export declare function isCloudflareNativeTimeout(value: unknown): boolean;
export declare function createCloudflareDeadline(onTimeout?: () => void): {
    run<T>(start: () => Promise<T>, onLate?: (value: T, lease: CloudflareNativeLease) => CloudflareRetirement): Promise<BoundaryBox<T>>;
    close(): void;
};
export declare function awaitCloudflareNative<T>(start: () => Promise<T>, onTimeout?: () => void, onLate?: (value: T, lease: CloudflareNativeLease) => CloudflareRetirement): Promise<BoundaryBox<T>>;
