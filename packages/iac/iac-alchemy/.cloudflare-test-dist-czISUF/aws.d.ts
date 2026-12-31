import type { Providers } from "@alchemy.run/aws";
import { type AlchemyPrimitiveMapper } from "./bindle.js";
export declare function describeAwsPrimitiveSupport(catalog: readonly {
    readonly factory: string;
    readonly allowVerbs: readonly string[];
}[]): import("./bindle.js").AlchemyPrimitiveSupport[];
export declare function awsBindleMappers<Entrypoint, Requirements>(): Readonly<{
    kv: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    bucket: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    queue: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    topic: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
}>;
