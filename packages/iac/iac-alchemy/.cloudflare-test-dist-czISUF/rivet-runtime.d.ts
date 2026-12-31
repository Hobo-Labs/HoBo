import { type AnyActorDefinition } from "rivetkit";
export type RivetHttpEntrypoint = () => unknown;
export interface RivetRequestContext {
    readonly name: string;
    readonly key: readonly string[];
    readonly vars: object;
}
export interface RivetAuthorizationRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: Headers;
}
export interface RivetHttpRequestObservation {
    readonly actorName: string;
    readonly actorKey: readonly string[];
    readonly request: RivetAuthorizationRequest;
}
export interface RivetHttpBinding<Entrypoint extends RivetHttpEntrypoint> {
    readonly actor: AnyActorDefinition;
    readonly actorName: string;
    readonly entrypoint: Entrypoint;
    readonly handle: (context: RivetRequestContext, request: Request) => Promise<Response>;
}
export declare function createRivetHttpActor<Entrypoint extends RivetHttpEntrypoint>(options: {
    readonly actorName: string;
    readonly entrypoint: Entrypoint;
    readonly authorizationTimeoutMs?: number;
    readonly authorizationCoverage?: "admission" | "admission-and-response";
    readonly authorize: (input: RivetHttpRequestObservation) => boolean | Promise<boolean>;
    readonly verifyEntrypoint?: () => boolean;
}): RivetHttpBinding<Entrypoint>;
export declare function isRivetHttpBinding(value: RivetHttpBinding<RivetHttpEntrypoint>): boolean;
