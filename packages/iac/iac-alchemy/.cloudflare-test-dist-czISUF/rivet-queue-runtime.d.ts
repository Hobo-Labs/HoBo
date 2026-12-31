import { type AnyActorDefinition } from "rivetkit";
import { type RawAccess } from "rivetkit/db";
export type RivetQueueOperation = "enqueue" | "dequeue" | "complete" | "release" | "extend";
export interface RivetQueueContext {
    readonly name: string;
    readonly key: readonly string[];
    readonly db: RawAccess;
}
export interface RivetQueueBinding {
    readonly actorName: string;
    readonly actor: AnyActorDefinition;
    readonly handle: (context: RivetQueueContext, request: Request) => Promise<Response>;
}
export declare function createRivetQueueActor(options: {
    readonly actorName: string;
    readonly authorize: (input: {
        readonly phase: "before" | "after";
        readonly actorName: string;
        readonly actorKey: readonly string[];
        readonly operation: RivetQueueOperation;
        readonly headers: Headers;
    }) => boolean | Promise<boolean>;
    readonly now: () => number;
    readonly verifyIngress?: (input: {
        readonly actorName: string;
        readonly actorKey: readonly string[];
        readonly operation: RivetQueueOperation;
        readonly maxRequestBytes: number;
        readonly maxChunkBytes: number;
    }) => boolean | Promise<boolean>;
}): RivetQueueBinding;
export declare function isRivetQueueBinding(binding: RivetQueueBinding): boolean;
