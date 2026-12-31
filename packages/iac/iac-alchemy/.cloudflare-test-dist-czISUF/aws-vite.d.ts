import { AlchemyContext } from "alchemy/AlchemyContext";
import { type AlchemyPrimitiveMapper } from "./bindle.js";
import { type AlchemySourceFence, type AlchemySourceRequirement } from "./source-fence.js";
type AwsViteEntrypoint = (...args: never[]) => object | string | number | boolean | null;
export declare function awsViteApp(root: string): () => never;
export declare function awsViteSource(bindleName: string, resourceName: string, sourcePath: string): AlchemySourceRequirement;
export declare function awsViteBindleMappers<Requirements>(options: {
    readonly projectRoot: string;
    readonly sourceFence: AlchemySourceFence;
}): Readonly<{
    web: AlchemyPrimitiveMapper<AwsViteEntrypoint, Requirements, import("alchemy").Stack | import("alchemy").Stage | AlchemyContext | import("@alchemy.run/aws").Providers | import("alchemy").Provider<import("alchemy/Command/Build").Build> | import("alchemy").Provider<import("alchemy/Website/Server").Server>>;
    kv: AlchemyPrimitiveMapper<AwsViteEntrypoint, Requirements, import("@alchemy.run/aws").Providers>;
    bucket: AlchemyPrimitiveMapper<AwsViteEntrypoint, Requirements, import("@alchemy.run/aws").Providers>;
    queue: AlchemyPrimitiveMapper<AwsViteEntrypoint, Requirements, import("@alchemy.run/aws").Providers>;
    topic: AlchemyPrimitiveMapper<AwsViteEntrypoint, Requirements, import("@alchemy.run/aws").Providers>;
}>;
export declare function describeAwsVitePrimitiveSupport(catalog: readonly {
    readonly factory: string;
    readonly allowVerbs: readonly string[];
}[], options: {
    readonly projectRoot: string;
    readonly sourceFence: AlchemySourceFence;
}): import("./bindle.js").AlchemyPrimitiveSupport[];
export {};
