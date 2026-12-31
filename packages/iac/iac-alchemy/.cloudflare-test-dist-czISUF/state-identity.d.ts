import type { StackPlan } from "alchemy/Alchemist";
import type * as Stack from "alchemy/Stack";
import { type StateService } from "alchemy/State";
import * as Effect from "effect/Effect";
export declare function safeAlchemyStateSegment(value: string): boolean;
export declare function alchemyStateScopeKey(stack: string, stage: string): string;
export declare function safeAlchemyFqn(value: string): boolean;
export declare function uniqueAlchemyFqns(values: readonly string[]): boolean;
export declare function safeAlchemyState(value: unknown, expected: string): boolean;
export declare function verifyAlchemyStateIdentities(plan: StackPlan): Effect.Effect<boolean>;
type StateScope = Readonly<{
    stack: string;
    stage: string;
}>;
export declare function guardAlchemyState(state: StateService, requestedScope: StateScope): StateService;
export declare function guardAlchemyStack<Output, Requirements>(stack: Stack.ConfiguredStack<Output, Requirements>, scope: StateScope): Stack.ConfiguredStack<Output, Requirements>;
export {};
