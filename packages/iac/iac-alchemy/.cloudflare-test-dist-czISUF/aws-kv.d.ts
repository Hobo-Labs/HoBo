import type { Credentials } from "@distilled.cloud/aws/Credentials";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Layer from "effect/Layer";
export declare const AWS_KV_MAX_KEY_BYTES = 2048;
export declare const AWS_KV_MAX_VALUE_BYTES: number;
export declare const AWS_KV_MAX_IN_FLIGHT = 32;
export declare const AWS_KV_DEADLINE_MS = 10000;
export type AwsKvOperation = "get" | "set" | "delete";
export interface AwsKvGrant {
    readonly tableName: string;
    readonly region: string;
    readonly resourceEpoch: string;
    readonly grantEpoch: string;
    readonly allow: readonly AwsKvOperation[];
}
export interface AwsKvStore {
    get(key: string): Promise<Uint8Array | undefined>;
    exists(key: string): Promise<boolean>;
    set(entry: {
        readonly key: string;
        readonly value: Uint8Array;
    }): Promise<void>;
    delete(key: string): Promise<void>;
}
export declare class AwsKvError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function createAwsDynamoKvStore(options: {
    readonly grant: AwsKvGrant;
    readonly verify: (grant: AwsKvGrant, operation: AwsKvOperation, key: string) => boolean;
    readonly layer: Layer.Layer<Credentials | HttpClient.HttpClient>;
}): AwsKvStore;
