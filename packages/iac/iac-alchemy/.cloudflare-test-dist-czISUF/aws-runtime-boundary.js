import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { createBoundaryDeferred, raceBoundary, } from "./async-boundary.js";
export const AWS_RUNTIME_MAX_IN_FLIGHT = 32;
export const AWS_RUNTIME_DEADLINE_MS = 10_000;
const schedule = setTimeout;
const cancel = clearTimeout;
const freeze = Object.freeze;
const runCallback = Effect.runCallback;
const isSuccess = Exit.isSuccess;
export function createAwsRuntimeBoundary(options) {
    let inFlight = 0;
    const beforeReturn = (operation, key) => {
        if (!options.authorize(operation, key))
            throw options.unavailable(operation);
    };
    const run = async (operation, key, effect) => {
        if (!options.authorize(operation, key))
            throw options.denied();
        if (inFlight >= AWS_RUNTIME_MAX_IN_FLIGHT)
            throw options.capacity();
        inFlight++;
        const completion = createBoundaryDeferred();
        const deadline = createBoundaryDeferred();
        try {
            runCallback(effect.pipe(Effect.provide(options.layer)), {
                onExit(exit) {
                    inFlight--;
                    if (isSuccess(exit))
                        completion.resolve(exit.value);
                    else
                        completion.reject(undefined);
                },
            });
        }
        catch {
            throw options.unavailable(operation);
        }
        const timer = schedule(() => deadline.reject(undefined), AWS_RUNTIME_DEADLINE_MS);
        try {
            const result = await raceBoundary(completion.promise, deadline.promise);
            beforeReturn(operation, key);
            return result;
        }
        catch {
            throw options.unavailable(operation);
        }
        finally {
            cancel(timer);
        }
    };
    return freeze({ run, beforeReturn });
}
//# sourceMappingURL=aws-runtime-boundary.js.map