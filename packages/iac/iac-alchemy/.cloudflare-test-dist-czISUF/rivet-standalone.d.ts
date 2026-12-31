import { DurableObject } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import type { AnyActorDefinition } from "rivetkit";
import { type AlchemySourceFence } from "./source-fence.js";
export interface RivetStandaloneBinding {
    readonly actorName: string;
    readonly actor: AnyActorDefinition;
}
export interface RivetStandaloneSource<Binding extends RivetStandaloneBinding> {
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
    readonly binding: Binding;
    readonly verifySource: (source: {
        readonly main: string;
        readonly sourceDigest: string;
        readonly sourceFence: AlchemySourceFence;
        readonly bindleName: string;
        readonly poolDigest: string;
        readonly isolationDigest: string;
        readonly poolHost: PoolHost["Service"];
        readonly resourceName: string;
        readonly registry: RivetStandaloneSource<Binding>["registry"];
        readonly binding: Binding;
    }) => boolean;
}
export declare function bindRivetStandaloneSource<Binding extends RivetStandaloneBinding>(input: RivetStandaloneSource<Binding>, isBinding: (value: Binding) => boolean, label: string): RivetStandaloneSource<Binding>;
export declare function rivetStandaloneResource<Binding extends RivetStandaloneBinding>(input: RivetStandaloneSource<Binding>, isBinding: (value: Binding) => boolean, label: string, sourceKind: string): Effect.Effect<DurableObject, never, import("@alchemy.run/rivet").Providers>;
