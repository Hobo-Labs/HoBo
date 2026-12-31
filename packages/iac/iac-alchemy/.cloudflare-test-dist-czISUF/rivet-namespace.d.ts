import { type Providers } from "@alchemy.run/rivet";
import * as Redacted from "effect/Redacted";
import type { AlchemyPrimitiveMapper } from "./bindle.js";
export interface RivetNamespaceDefinition {
    readonly bindleName: string;
    readonly resourceName: string;
    readonly endpoint: string;
    readonly namespaceName: string;
    readonly token: Redacted.Redacted<string>;
}
export declare function rivetNamespaceResourceId(bindleName: string, resourceName: string): string;
export declare function rivetNamespaceBindleMappers<Entrypoint, Requirements>(definitions: readonly RivetNamespaceDefinition[]): Readonly<{
    project: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
}>;
