import { DurableObject } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import type { AnyActorDefinition } from "rivetkit";
import { type RivetQueueBinding } from "./rivet-queue-runtime.js";
import { type AlchemySourceFence } from "./source-fence.js";
export type { RivetQueueBinding, RivetQueueOperation, } from "./rivet-queue-runtime.js";
export { createRivetQueueActor, isRivetQueueBinding, } from "./rivet-queue-runtime.js";
export interface RivetAsyncQueueSource {
    readonly main: string;
    readonly resourceName: string;
    readonly bindleName: string;
    readonly sourceDigest: string;
    readonly sourceFence: AlchemySourceFence;
    readonly poolDigest: string;
    readonly isolationDigest: string;
    readonly poolHost: PoolHost["Service"];
    readonly registry: {
        readonly config: {
            readonly use: Readonly<Record<string, AnyActorDefinition>>;
        };
    };
    readonly binding: RivetQueueBinding;
    readonly verifySource: (source: {
        readonly main: string;
        readonly sourceDigest: string;
        readonly sourceFence: AlchemySourceFence;
        readonly bindleName: string;
        readonly poolDigest: string;
        readonly isolationDigest: string;
        readonly poolHost: PoolHost["Service"];
        readonly resourceName: string;
        readonly registry: RivetAsyncQueueSource["registry"];
        readonly binding: RivetQueueBinding;
    }) => boolean;
}
export declare function bindRivetAsyncQueueSource(input: RivetAsyncQueueSource): RivetAsyncQueueSource;
export declare function rivetAsyncQueueResource(input: RivetAsyncQueueSource): Effect.Effect<DurableObject, never, import("@alchemy.run/rivet").Providers>;
type Json = null | boolean | number | string | Json[] | {
    readonly [key: string]: Json;
};
export interface RivetAsyncQueueMessage {
    readonly messageId: string;
    readonly queueName: string;
    readonly idempotencyKey: string;
    readonly body: Json;
    readonly leaseId: string;
    readonly leaseExpiresAt: string;
    readonly deliveryAttempt: number;
}
export interface RivetAsyncQueueTransport {
    readonly scope: {
        readonly tenantId: string;
        readonly instanceId: string;
        readonly actorName: string;
        readonly actorKey: readonly string[];
    };
    fetch(path: string, init: RequestInit): Promise<Response>;
    verifyDispatch(input: {
        readonly scope: RivetAsyncQueueTransport["scope"];
        readonly operation: string;
        readonly requestBody: string;
        readonly maxAttempts: 1;
        readonly fetch: RivetAsyncQueueTransport["fetch"];
        readonly receiver: RivetAsyncQueueTransport;
    } & ({
        readonly phase: "before";
    } | {
        readonly phase: "after";
        readonly responseStatus: number;
        readonly responseDigest: string;
    })): boolean | Promise<boolean>;
    verifyResponseBounds?(input: {
        readonly scope: RivetAsyncQueueTransport["scope"];
        readonly operation: string;
        readonly maxResponseBytes: number;
        readonly maxChunkBytes: number;
    }): boolean | Promise<boolean>;
}
export declare class RivetAsyncQueueError extends Error {
    readonly code: "invalid-argument" | "forbidden" | "not-found" | "lease-lost" | "idempotency-conflict" | "capacity-exhausted" | "outcome-unknown";
    readonly operation: string;
    constructor(code: "invalid-argument" | "forbidden" | "not-found" | "lease-lost" | "idempotency-conflict" | "capacity-exhausted" | "outcome-unknown", operation: string);
}
export declare function createRivetAsyncQueueClient(transport: RivetAsyncQueueTransport): Readonly<{
    enqueue(idempotencyKey: string, body: Json, availableAtMs?: number): Promise<{
        messageId: string;
        idempotencyKey: string;
        deduped: boolean;
    }>;
    dequeue(maxMessages: number, visibilityTimeoutMs: number): Promise<RivetAsyncQueueMessage[]>;
    complete(messageId: string, leaseId: string): Promise<{
        messageId: string;
        deduped: boolean;
    }>;
    release(messageId: string, leaseId: string): Promise<{
        messageId: string;
    }>;
    extend(messageId: string, leaseId: string, visibilityTimeoutMs: number): Promise<RivetAsyncQueueMessage>;
}>;
