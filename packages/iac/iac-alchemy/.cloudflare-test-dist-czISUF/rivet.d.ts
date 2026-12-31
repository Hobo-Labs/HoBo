import { DurableObject, type Providers } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import type { ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { AnyActorDefinition } from "rivetkit";
import type { PrimitiveDeclaration } from "./bindle.js";
import { type RivetHttpBinding, type RivetHttpEntrypoint } from "./rivet-runtime.js";
import { type AlchemySourceFence } from "./source-fence.js";
export { describeRivetPrimitiveSupport, type RivetPrimitiveSupport, } from "./rivet-catalog.js";
export interface RivetRegistry {
    readonly config: {
        readonly use: Readonly<Record<string, AnyActorDefinition>>;
    };
}
export interface RivetHttpSource<Entrypoint extends RivetHttpEntrypoint> {
    readonly main: string;
    readonly resourceName: string;
    readonly kind: "api" | "web" | "service";
    readonly actorName: string;
    readonly sourceDigest: string;
    readonly sourceFence: AlchemySourceFence;
    readonly registry: RivetRegistry;
    readonly binding: RivetHttpBinding<Entrypoint>;
    readonly verifySource: (source: {
        readonly main: string;
        readonly sourceDigest: string;
        readonly resourceName: string;
        readonly actorName: string;
        readonly registry: RivetRegistry;
        readonly binding: RivetHttpBinding<Entrypoint>;
    }) => boolean;
}
export declare function bindRivetHttpSource<Entrypoint extends RivetHttpEntrypoint>(input: RivetHttpSource<Entrypoint>): RivetHttpSource<Entrypoint>;
interface ValidationInput<Entrypoint, Requirements> {
    readonly declaration: PrimitiveDeclaration;
    readonly entrypoint: Entrypoint | undefined;
    readonly requirements: Requirements;
    readonly bindleName: string;
    readonly dependencyDeclarations: Readonly<Record<string, PrimitiveDeclaration>>;
}
export declare function createRivetPrimitiveMappers<Entrypoint extends RivetHttpEntrypoint, Requirements>(sourceInput: RivetHttpSource<Entrypoint>): Readonly<{
    api: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: ValidationInput<Entrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, ResourceLike>>;
        }) => Effect.Effect<{
            primary: DurableObject;
            resources: readonly DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, PoolHost | Providers>;
    }>;
    web: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: ValidationInput<Entrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, ResourceLike>>;
        }) => Effect.Effect<{
            primary: DurableObject;
            resources: readonly DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, PoolHost | Providers>;
    }>;
    service: Readonly<{
        resourceTypes: readonly string[];
        operations: readonly string[];
        annotations: readonly string[];
        bindsEntrypoint: true;
        limitations: readonly string[];
        validate: (input: ValidationInput<Entrypoint, Requirements>) => void;
        build: (input: ValidationInput<Entrypoint, Requirements> & {
            readonly dependencies: Readonly<Record<string, ResourceLike>>;
        }) => Effect.Effect<{
            primary: DurableObject;
            resources: readonly DurableObject[];
            boundDependencies: readonly string[];
            boundEntrypoint: Entrypoint;
        }, never, PoolHost | Providers>;
    }>;
}>;
