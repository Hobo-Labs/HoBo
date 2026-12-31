import { type RivetAsyncKvOperation } from "./rivet-kv-protocol.js";
import { type RivetAsyncKvBinding } from "./rivet-kv-runtime.js";
import { type RivetStandaloneSource } from "./rivet-standalone.js";
export type { RivetAsyncKvOperation } from "./rivet-kv-protocol.js";
export { RIVET_ASYNC_KV_CAPABILITIES, RIVET_ASYNC_KV_LIMITS, } from "./rivet-kv-protocol.js";
export type { RivetAsyncKvAuthorization, RivetAsyncKvBinding, RivetAsyncKvContext, RivetAsyncKvOptions, } from "./rivet-kv-runtime.js";
export { createRivetAsyncKvActor, isRivetAsyncKvBinding, } from "./rivet-kv-runtime.js";
export type RivetAsyncKvSource = RivetStandaloneSource<RivetAsyncKvBinding>;
export declare function bindRivetAsyncKvSource(input: RivetAsyncKvSource): RivetAsyncKvSource;
export declare function rivetAsyncKvResource(input: RivetAsyncKvSource): import("effect/Effect").Effect<import("@alchemy.run/rivet").DurableObject, never, import("@alchemy.run/rivet").Providers>;
export type RivetAsyncKvResult<T> = {
    readonly status: "ok";
    readonly value: T;
} | {
    readonly status: "denied";
    readonly code: "invalid-argument" | "forbidden" | "capacity-exhausted" | "unavailable";
} | {
    readonly status: "unknown";
    readonly code: "outcome-unknown";
    readonly operation: Readonly<{
        readonly requestId: string;
        readonly fingerprint: string;
    }>;
};
export type RivetAsyncKvTransportClaim = Readonly<{
    readonly actorName: string;
    readonly actorId: string;
    readonly actorKey: readonly string[];
    readonly singleDispatch: true;
    readonly semanticDigest: string;
    readonly operation: RivetAsyncKvOperation;
    readonly requestId: string;
    readonly fingerprint: string;
    readonly fetch: RivetAsyncKvTransport["fetch"];
    readonly receiver: RivetAsyncKvTransport;
    readonly request: Readonly<{
        readonly method: "POST";
        readonly path: string;
        readonly redirect: "error";
        readonly byteLength: number;
        readonly sha256: string;
    }>;
    readonly maxResponseBytes: number;
    readonly maxChunkBytes: number;
}> & ({
    readonly phase: "dispatch";
} | {
    readonly phase: "receipt";
    readonly response: Readonly<{
        readonly status: number;
        readonly byteLength: number;
        readonly sha256: string;
    }>;
});
export interface RivetAsyncKvTransport {
    readonly actorName: string;
    readonly actorId: string;
    readonly actorKey: readonly string[];
    readonly semanticDigest: string;
    readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
    readonly verifyTransport: (claim: RivetAsyncKvTransportClaim) => boolean | Promise<boolean>;
}
export declare function createRivetAsyncKvClient(transport: RivetAsyncKvTransport): Readonly<{
    get: (key: string) => Promise<RivetAsyncKvResult<Uint8Array | undefined>>;
    set: (key: string, value: Uint8Array) => Promise<RivetAsyncKvResult<undefined>>;
    delete: (key: string) => Promise<RivetAsyncKvResult<undefined>>;
    exists: (key: string) => Promise<RivetAsyncKvResult<boolean>>;
}>;
