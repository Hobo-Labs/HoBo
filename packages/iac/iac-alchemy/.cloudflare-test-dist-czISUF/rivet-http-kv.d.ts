import type { Providers } from "@alchemy.run/rivet";
import type { AlchemyPrimitiveInput, AlchemyPrimitiveMapper } from "./bindle.js";
import { createRivetAsyncKvClient, type RivetAsyncKvTransport } from "./rivet-kv.js";
import { type RivetAsyncKvBinding } from "./rivet-kv-runtime.js";
import { type RivetPoolSource } from "./rivet-multi.js";
import { type RivetHttpBinding, type RivetHttpEntrypoint, type RivetHttpRequestObservation } from "./rivet-runtime.js";
type KvClient = ReturnType<typeof createRivetAsyncKvClient>;
export interface RivetHttpKvScope {
    readonly actorName: string;
    readonly actorId: string;
    readonly actorKey: readonly string[];
    readonly semanticDigest: string;
}
export interface RivetHttpKvApplication {
    readonly http: RivetHttpBinding<RivetHttpEntrypoint>;
    readonly storage: RivetAsyncKvBinding;
}
export interface RivetHttpKvApplicationOptions {
    readonly actorName: string;
    readonly authorizationTimeoutMs?: number;
    readonly storage: RivetAsyncKvBinding;
    readonly transport: RivetAsyncKvTransport;
    readonly verifyScope: (claim: Readonly<{
        readonly httpActorName: string;
        readonly storage: RivetAsyncKvBinding;
        readonly scope: RivetHttpKvScope;
        readonly transport: RivetAsyncKvTransport;
    }>) => boolean;
    readonly authorize: (claim: RivetHttpRequestObservation & {
        readonly storage: RivetHttpKvScope;
    }) => boolean | Promise<boolean>;
    readonly application: (client: KvClient) => (request: Request) => Response | Promise<Response>;
}
export declare function createRivetHttpKvApplication(input: RivetHttpKvApplicationOptions): RivetHttpKvApplication;
export interface RivetHttpKvPoolClaim extends RivetPoolSource<RivetHttpEntrypoint> {
    readonly application: RivetHttpKvApplication;
}
export interface RivetHttpKvMapperOptions extends RivetPoolSource<RivetHttpEntrypoint> {
    readonly application: RivetHttpKvApplication;
    readonly verifyPool: (claim: RivetHttpKvPoolClaim) => boolean;
}
type HttpMapper<Requirements> = AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> & {
    readonly validate: (input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>) => void;
};
export type RivetHttpKvMappers<Requirements> = Readonly<Record<"api" | "web" | "service", HttpMapper<Requirements>>>;
export declare function createRivetHttpKvMappers<Requirements>(input: RivetHttpKvMapperOptions): RivetHttpKvMappers<Requirements>;
export {};
