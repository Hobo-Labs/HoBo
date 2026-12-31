import { type AlchemyPrimitiveMapper, type AlchemyPrimitiveSupport } from "./bindle.js";
export interface RivetPrimitiveSupport extends AlchemyPrimitiveSupport {
    readonly reason: string;
}
export declare function describeRivetPrimitiveSupport<Entrypoint, Requirements, Services>(catalog: readonly {
    readonly factory: string;
    readonly allowVerbs: readonly string[];
}[], mappers: Readonly<Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>>>): RivetPrimitiveSupport[];
