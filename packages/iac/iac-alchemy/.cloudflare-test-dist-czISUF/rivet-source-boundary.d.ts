import { type AnyActorDefinition } from "rivetkit";
export declare function rivetOwnData<Value>(input: unknown, key: string): Value | undefined;
export declare function inspectRivetRegistry(input: unknown): Readonly<{
    readonly names: readonly string[];
    readonly actor: (name: string) => AnyActorDefinition | undefined;
}> | undefined;
