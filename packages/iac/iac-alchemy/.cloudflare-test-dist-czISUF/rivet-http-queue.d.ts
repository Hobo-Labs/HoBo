import type { Providers } from "@alchemy.run/rivet";
import type { AlchemyPrimitiveInput, AlchemyPrimitiveMapper } from "./bindle.js";
import { type RivetPoolSource } from "./rivet-multi.js";
import { createRivetAsyncQueueClient, type RivetAsyncQueueTransport } from "./rivet-queue.js";
import { type RivetQueueBinding } from "./rivet-queue-runtime.js";
import { type RivetHttpBinding, type RivetHttpEntrypoint, type RivetHttpRequestObservation } from "./rivet-runtime.js";
export type RivetHttpQueueScope = RivetAsyncQueueTransport["scope"];
type QueueClient = ReturnType<typeof createRivetAsyncQueueClient>;
export interface RivetHttpQueueApplication {
    readonly http: RivetHttpBinding<RivetHttpEntrypoint>;
    readonly queue: RivetQueueBinding;
}
export interface RivetHttpQueueApplicationOptions {
    readonly actorName: string;
    readonly authorizationTimeoutMs?: number;
    readonly queue: RivetQueueBinding;
    readonly transport: RivetAsyncQueueTransport;
    readonly verifyScope: (claim: Readonly<{
        readonly httpActorName: string;
        readonly queue: RivetQueueBinding;
        readonly scope: RivetHttpQueueScope;
        readonly transport: RivetAsyncQueueTransport;
    }>) => boolean;
    readonly authorize: (claim: RivetHttpRequestObservation & {
        readonly queue: RivetHttpQueueScope;
    }) => boolean | Promise<boolean>;
    readonly application: (client: QueueClient) => (request: Request) => Response | Promise<Response>;
}
export declare function createRivetHttpQueueApplication(input: RivetHttpQueueApplicationOptions): RivetHttpQueueApplication;
export interface RivetHttpQueuePoolClaim extends RivetPoolSource<RivetHttpEntrypoint> {
    readonly application: RivetHttpQueueApplication;
}
export interface RivetHttpQueueMapperOptions extends RivetPoolSource<RivetHttpEntrypoint> {
    readonly application: RivetHttpQueueApplication;
    readonly verifyPool: (claim: RivetHttpQueuePoolClaim) => boolean;
}
type HttpMapper<Requirements> = AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> & {
    readonly validate: (input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>) => void;
};
export type RivetHttpQueueMappers<Requirements> = Readonly<Record<"api" | "web" | "service", HttpMapper<Requirements>>>;
export declare function createRivetHttpQueueMappers<Requirements>(input: RivetHttpQueueMapperOptions): RivetHttpQueueMappers<Requirements>;
export {};
