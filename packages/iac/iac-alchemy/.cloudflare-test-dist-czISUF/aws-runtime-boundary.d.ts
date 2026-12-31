import type { Credentials } from "@distilled.cloud/aws/Credentials";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Layer from "effect/Layer";
import { type BoundaryBox } from "./async-boundary.js";
export declare const AWS_RUNTIME_MAX_IN_FLIGHT = 32;
export declare const AWS_RUNTIME_DEADLINE_MS = 10000;
export declare function createAwsRuntimeBoundary<Operation extends string>(options: {
    readonly layer: Layer.Layer<Credentials | HttpClient.HttpClient>;
    readonly authorize: (operation: Operation, key: string) => boolean;
    readonly denied: () => Error;
    readonly capacity: () => Error;
    readonly unavailable: (operation: Operation) => Error;
}): Readonly<{
    run: <T>(operation: Operation, key: string, effect: Effect.Effect<T, unknown, Credentials | HttpClient.HttpClient>) => Promise<BoundaryBox<T>>;
    beforeReturn: (operation: Operation, key: string) => void;
}>;
