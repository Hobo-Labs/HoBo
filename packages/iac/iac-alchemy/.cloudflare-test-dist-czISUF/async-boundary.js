/* oxlint-disable anti-slop/no-unknown-parameters -- SAFETY: promise rejection reasons remain opaque and are never interpreted as authority. */
const NativePromise = Promise;
const nativeThen = Promise.prototype.then;
const nativeResolve = Promise.resolve;
const apply = Reflect.apply;
const freeze = Object.freeze;
const create = Object.create;
const define = Object.defineProperty;
const weakAdd = WeakSet.prototype.add;
const weakHas = WeakSet.prototype.has;
const species = Symbol.species;
class BoundaryPromise extends NativePromise {
}
define(BoundaryPromise.prototype, "then", {
    value: nativeThen,
    writable: false,
    configurable: false,
});
define(BoundaryPromise, species, {
    value: BoundaryPromise,
    writable: false,
    configurable: false,
});
define(BoundaryPromise, "resolve", {
    value: nativeResolve,
    writable: false,
    configurable: false,
});
freeze(BoundaryPromise.prototype);
freeze(BoundaryPromise);
const branded = new WeakSet();
export function createBoundaryDeferred() {
    let resolve;
    let reject;
    const promise = new BoundaryPromise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    apply(weakAdd, branded, [promise]);
    freeze(promise);
    return freeze({
        promise,
        resolve(value) {
            const box = create(null);
            const field = create(null);
            field.value = value;
            field.enumerable = true;
            define(box, "value", freeze(field));
            resolve(freeze(box));
        },
        reject(reason) {
            reject(reason);
        },
    });
}
function attachBoundary(source, result) {
    apply(nativeThen, source, [
        (box) => {
            result.resolve(box.value);
        },
        (error) => {
            result.reject(error);
        },
    ]);
}
export function raceBoundary(first, second) {
    if (!apply(weakHas, branded, [first]) || !apply(weakHas, branded, [second]))
        throw new TypeError("boundary promises required");
    const result = createBoundaryDeferred();
    attachBoundary(first, result);
    attachBoundary(second, result);
    return result.promise;
}
export function observeBoundary(promise, onValue, onError) {
    if (!apply(weakHas, branded, [promise]))
        throw new TypeError("boundary promise required");
    apply(nativeThen, promise, [
        (box) => {
            try {
                onValue(box.value);
            }
            catch {
                try {
                    onError();
                }
                catch { }
            }
        },
        () => {
            try {
                onError();
            }
            catch { }
        },
    ]);
}
//# sourceMappingURL=async-boundary.js.map