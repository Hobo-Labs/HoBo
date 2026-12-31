import type { Providers } from "@alchemy.run/aws";
import type { AlchemyPrimitiveMapper, BindleForAlchemy } from "./bindle.js";
export declare function awsDynamoKv(): Readonly<{
    provider: "aws";
    option: "dynamodb-kv";
    config: Readonly<{
        runtime: "node-js";
        consistency: "strong";
        maxValueBytes: 262144;
    }>;
}>;
export declare function withAwsDynamoKv<Entrypoint, Requirements>(bindle: BindleForAlchemy<Entrypoint, Requirements>, choices: Readonly<Record<string, true>>): BindleForAlchemy<Entrypoint, Requirements>;
export declare function awsDynamoKvBindleMappers<Entrypoint, Requirements>(): Readonly<{
    kv: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    bucket: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    queue: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
    topic: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers>;
}>;
