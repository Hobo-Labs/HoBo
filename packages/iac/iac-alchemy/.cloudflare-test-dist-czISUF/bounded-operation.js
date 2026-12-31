/* oxlint-disable anti-slop/no-unknown-parameters -- SAFETY: this internal boundary carries opaque fulfillment values and rejection reasons without interpreting them. */
import { types } from "node:util";
const NativePromise = Promise;
const nativePrototype = NativePromise.prototype;
const nativeThen = nativePrototype.then;
const isPromise = types.isPromise;
const isProxy = types.isProxy;
const getPrototype = Object.getPrototypeOf;
const getDescriptor = Object.getOwnPropertyDescriptor;
const define = Object.defineProperty;
const create = Object.create;
const freeze = Object.freeze;
const hasOwn = Object.hasOwn;
const apply = Reflect.apply;
const deleteProperty = Reflect.deleteProperty;
const schedule = setTimeout;
const cancel = clearTimeout;
const enqueue = queueMicrotask;
const number = Number;
function descriptor(value, enumerable = false, configurable = false, writable = false) {
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: this fresh null-prototype record contains only descriptor data.
    const result = create(null);
    result.value = value;
    result.enumerable = enumerable;
    result.configurable = configurable;
    result.writable = writable;
    return freeze(result);
}
class BoundaryPromise extends NativePromise {
}
define(BoundaryPromise, Symbol.species, descriptor(BoundaryPromise));
define(BoundaryPromise.prototype, "then", descriptor(nativeThen));
freeze(BoundaryPromise.prototype);
freeze(BoundaryPromise);
const constructorDescriptor = descriptor(BoundaryPromise, false, true);
function box(value) {
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the sole field is defined on a fresh null-prototype object.
    const result = create(null);
    define(result, "value", descriptor(value, true));
    return freeze(result);
}
export function boundedOperation(deadline, start, onTimeout, isExpired, timeoutError) {
    return new BoundaryPromise((resolve, reject) => {
        let timer;
        let settled = false;
        const rejectExpired = (notify) => {
            if (settled)
                return;
            settled = true;
            deadline.expired = true;
            try {
                if (timer !== undefined)
                    cancel(timer);
            }
            catch {
                deadline.expired = true;
            }
            let error;
            try {
                error = timeoutError();
            }
            catch (cause) {
                error = cause;
            }
            if (notify) {
                try {
                    onTimeout();
                }
                catch {
                    deadline.expired = true;
                }
            }
            reject(error);
        };
        const expire = () => rejectExpired(true);
        deadline.signalTimeout = expire;
        try {
            if (isExpired()) {
                rejectExpired(false);
                return;
            }
            const remaining = number((deadline.expiresAt - deadline.lastObserved + 999999n) / 1000000n);
            timer = schedule(expire, remaining < 1 ? 1 : remaining);
            if (deadline.expired) {
                cancel(timer);
                rejectExpired(false);
                return;
            }
            enqueue(() => {
                try {
                    if (isExpired()) {
                        rejectExpired(false);
                        return;
                    }
                    let pending;
                    try {
                        pending = start();
                    }
                    catch (error) {
                        if (isExpired()) {
                            rejectExpired(false);
                            return;
                        }
                        if (timer !== undefined)
                            cancel(timer);
                        settled = true;
                        reject(error);
                        return;
                    }
                    if (isProxy(pending) ||
                        !isPromise(pending) ||
                        getPrototype(pending) !== nativePrototype) {
                        expire();
                        return;
                    }
                    const current = getDescriptor(pending, "constructor");
                    if (current !== undefined &&
                        (!hasOwn(current, "value") ||
                            current.value !== NativePromise ||
                            !current.configurable)) {
                        expire();
                        return;
                    }
                    const original = current === undefined
                        ? undefined
                        : descriptor(current.value, current.enumerable, current.configurable, current.writable);
                    define(pending, "constructor", constructorDescriptor);
                    try {
                        apply(nativeThen, pending, [
                            (value) => {
                                try {
                                    if (isExpired()) {
                                        rejectExpired(false);
                                        return;
                                    }
                                    if (timer !== undefined)
                                        cancel(timer);
                                    const result = box(value);
                                    settled = true;
                                    resolve(result);
                                }
                                catch {
                                    expire();
                                }
                            },
                            (error) => {
                                try {
                                    if (isExpired()) {
                                        rejectExpired(false);
                                        return;
                                    }
                                    if (timer !== undefined)
                                        cancel(timer);
                                    settled = true;
                                    reject(error);
                                }
                                catch {
                                    expire();
                                }
                            },
                        ]);
                    }
                    finally {
                        if (original === undefined)
                            deleteProperty(pending, "constructor");
                        else
                            define(pending, "constructor", original);
                    }
                }
                catch {
                    expire();
                }
            });
        }
        catch {
            expire();
        }
    });
}
/* oxlint-enable anti-slop/no-unknown-parameters */
//# sourceMappingURL=bounded-operation.js.map