import { type ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
export interface PrimitiveDeclaration {
    readonly kind: string;
    readonly name: string;
    readonly stableId: string;
    readonly declaredAllow: readonly string[];
    readonly dependsOn: readonly string[];
    readonly annotations: readonly {
        readonly provider: string;
        readonly option: string;
        readonly config: object;
    }[];
}
export interface BindleForAlchemy<Entrypoint, Requirements> {
    readonly name: string;
    readonly resources: Readonly<Record<string, PrimitiveDeclaration>>;
    readonly connectors?: Readonly<Record<string, {
        readonly kind: "connector";
    }>>;
    readonly edges: readonly {
        readonly from: string;
        readonly to: string;
    }[];
    readonly requirements: Requirements;
    entrypoint(name: string): Entrypoint | undefined;
}
export interface AlchemyPrimitiveMapper<Entrypoint, Requirements, Services> {
    readonly resourceTypes: readonly string[];
    readonly operations: readonly string[];
    readonly annotations: readonly string[];
    readonly bindsEntrypoint: boolean;
    readonly limitations?: readonly string[];
    readonly validateGraph?: (graph: AlchemyPrimitiveGraph<Requirements>) => void;
    readonly validate?: (input: AlchemyPrimitiveInput<Entrypoint, Requirements>) => void;
    readonly build: (input: AlchemyPrimitiveInput<Entrypoint, Requirements> & {
        readonly dependencies: Readonly<Record<string, ResourceLike>>;
        readonly priorPrimitives?: Readonly<Record<string, ResourceLike>>;
    }) => Effect.Effect<AlchemyMappedPrimitive<Entrypoint>, never, Services>;
}
export interface AlchemyPrimitiveGraph<Requirements> {
    readonly bindleName: string;
    readonly requirements: Requirements;
    readonly nodes: Readonly<Record<string, Readonly<{
        readonly declaration: PrimitiveDeclaration;
        readonly dependencies: readonly string[];
    }>>>;
}
export interface AlchemyPrimitiveInput<Entrypoint, Requirements> {
    readonly bindleName: string;
    readonly declaration: PrimitiveDeclaration;
    readonly requirements: Requirements;
    readonly entrypoint: Entrypoint | undefined;
    readonly dependencyDeclarations: Readonly<Record<string, PrimitiveDeclaration>>;
}
export interface AlchemyMappedPrimitive<Entrypoint> {
    readonly primary: ResourceLike;
    readonly resources: readonly ResourceLike[];
    readonly sharedDependency?: string;
    readonly sharedPrimitive?: string;
    readonly boundDependencies: readonly string[];
    readonly boundEntrypoint?: Entrypoint;
}
export interface AlchemyBindleMapping {
    readonly primary: Readonly<Record<string, ResourceLike>>;
    readonly resources: readonly ResourceLike[];
}
export type AlchemyRequirementsDecision = {
    readonly status: "supported";
} | {
    readonly status: "unsupported";
    readonly reason: string;
};
export interface AlchemyBindleOptions<Requirements> {
    readonly assessRequirements: (requirements: Requirements) => AlchemyRequirementsDecision;
}
export interface AlchemyPrimitiveSupport {
    readonly kind: string;
    readonly status: "supported" | "partial" | "unsupported";
    readonly resourceTypes: readonly string[];
    readonly supportedOperations: readonly string[];
    readonly unsupportedOperations: readonly string[];
    readonly supportedAnnotations: readonly string[];
    readonly bindsEntrypoint: boolean;
    readonly limitations: readonly string[];
}
export declare function describeAlchemyPrimitiveSupport<Entrypoint, Requirements, Services>(catalog: readonly {
    readonly factory: string;
    readonly allowVerbs: readonly string[];
}[], mappers: Readonly<Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>>>): AlchemyPrimitiveSupport[];
export declare function mapBindleToAlchemy<Entrypoint, Requirements, Services>(bindle: BindleForAlchemy<Entrypoint, Requirements>, mappers: Readonly<Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>>>, options: AlchemyBindleOptions<Requirements>): Effect.Effect<AlchemyBindleMapping, never, Services>;
