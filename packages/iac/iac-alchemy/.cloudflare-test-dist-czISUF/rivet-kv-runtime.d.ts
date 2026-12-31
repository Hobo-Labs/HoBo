import { type AnyActorDefinition } from "rivetkit";
import { type RawAccess } from "rivetkit/db";
import { RIVET_ASYNC_KV_CAPABILITIES, type RivetAsyncKvOperation } from "./rivet-kv-protocol.js";
export interface RivetAsyncKvContext {
    readonly name: string;
    readonly key: readonly string[];
    readonly db: RawAccess;
}
export interface RivetAsyncKvBinding {
    readonly actorName: string;
    readonly semanticDigest: string;
    readonly capabilities: typeof RIVET_ASYNC_KV_CAPABILITIES;
    readonly actor: AnyActorDefinition;
    readonly handle: (context: RivetAsyncKvContext, request: Request) => Promise<Response>;
}
export type RivetAsyncKvAuthorization = {
    readonly phase: "access" | "operation" | "delivery";
    readonly actorName: string;
    readonly actorKey: readonly string[];
    readonly semanticDigest: string;
    readonly operation: RivetAsyncKvOperation;
    readonly requestId: string;
    readonly fingerprint: string;
    readonly headers: Headers;
    readonly key?: string;
};
export interface RivetAsyncKvOptions {
    readonly actorName: string;
    readonly semanticDigest: string;
    readonly authorize: (input: RivetAsyncKvAuthorization) => boolean | Promise<boolean>;
    readonly verifyIngress: (input: {
        readonly actorName: string;
        readonly actorKey: readonly string[];
        readonly semanticDigest: string;
        readonly operation: RivetAsyncKvOperation;
        readonly maxRequestBytes: number;
        readonly maxChunkBytes: number;
        readonly maxHeaderBytes: number;
        readonly maxChunks: number;
    }) => boolean | Promise<boolean>;
}
export declare function migrateRivetAsyncKv(database: RawAccess): Promise<void>;
export declare function createRivetAsyncKvActor(options: RivetAsyncKvOptions): RivetAsyncKvBinding;
export declare function isRivetAsyncKvBinding(binding: RivetAsyncKvBinding): boolean;
