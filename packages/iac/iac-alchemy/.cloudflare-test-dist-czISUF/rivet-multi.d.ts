import { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import { createRivetPrimitiveMappers, type RivetHttpSource } from "./rivet.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
export interface RivetPoolSource<Entrypoint extends RivetHttpEntrypoint> {
    readonly source: RivetHttpSource<Entrypoint>;
    readonly poolDigest: string;
    readonly isolationDigest: string;
    readonly poolHost: PoolHost["Service"];
}
export type RivetPoolVerifier<Entrypoint extends RivetHttpEntrypoint> = (entry: RivetPoolSource<Entrypoint>) => boolean;
type SingleMapper<Entrypoint extends RivetHttpEntrypoint, Requirements> = ReturnType<typeof createRivetPrimitiveMappers<Entrypoint, Requirements>>["web"];
type ValidationInput<Entrypoint extends RivetHttpEntrypoint, Requirements> = Parameters<SingleMapper<Entrypoint, Requirements>["validate"]>[0];
type BuildInput<Entrypoint extends RivetHttpEntrypoint, Requirements> = Parameters<SingleMapper<Entrypoint, Requirements>["build"]>[0];
export declare function createRivetMultiPoolPrimitiveMappers<Entrypoint extends RivetHttpEntrypoint, Requirements>(inputs: readonly RivetPoolSource<Entrypoint>[], verifyPool: RivetPoolVerifier<Entrypoint>): Readonly<{
    api: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: BuildInput<Entrypoint, Requirements>) => Effect.Effect<{
            primary: import("@alchemy.run/rivet").DurableObject;
            resources: readonly import("@alchemy.run/rivet").DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, import("@alchemy.run/rivet").Providers>;
    }>;
    web: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: BuildInput<Entrypoint, Requirements>) => Effect.Effect<{
            primary: import("@alchemy.run/rivet").DurableObject;
            resources: readonly import("@alchemy.run/rivet").DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, import("@alchemy.run/rivet").Providers>;
    }>;
    service: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: BuildInput<Entrypoint, Requirements>) => Effect.Effect<{
            primary: import("@alchemy.run/rivet").DurableObject;
            resources: readonly import("@alchemy.run/rivet").DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, import("@alchemy.run/rivet").Providers>;
    }>;
}>;
export {};
