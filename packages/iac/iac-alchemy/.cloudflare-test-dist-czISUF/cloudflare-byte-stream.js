/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-runtime-typeof -- SAFETY: native stream values are inspected at the Worker boundary. */
import { createBoundaryDeferred, observeBoundary } from "./async-boundary.js";
import { cancelCloudflareNative, quarantineCloudflareNative, releaseCloudflareNative, reserveCloudflareNative, } from "./cloudflare-capacity.js";
import { createCloudflareDeadline, isCloudflareNativeTimeout, } from "./cloudflare-native-await.js";
import { cloudflareByobOptions, cloudflareNonThenable, } from "./cloudflare-web-options.js";
const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const define = Object.defineProperty;
const create = Object.create;
const min = Math.min;
const isSafeInteger = Number.isSafeInteger;
const NativeBytes = Uint8Array;
const typedArrayPrototype = Object.getPrototypeOf(NativeBytes.prototype);
const byteLength = descriptor(typedArrayPrototype, "byteLength")?.get;
const byteBuffer = descriptor(typedArrayPrototype, "buffer")?.get;
const setBytes = NativeBytes.prototype.set;
const getReader = ReadableStream.prototype.getReader;
const cancelStream = ReadableStream.prototype.cancel;
const read = ReadableStreamBYOBReader.prototype.read;
const cancelReader = ReadableStreamBYOBReader.prototype.cancel;
const releaseLock = ReadableStreamBYOBReader.prototype.releaseLock;
function cancel(value, method, transferred, canRelease) {
    return cancelCloudflareNative(() => apply(method, value, []), transferred, canRelease);
}
export function cancelCloudflareByteStream(body, transferred) {
    return cancel(body, cancelStream, transferred);
}
export async function readCloudflareByteStream(body, maximum, allowEmptyChunks, failure) {
    if (!isSafeInteger(maximum) || maximum < 0 || maximum > 1_048_576)
        throw failure("invalid");
    if (byteLength === undefined || byteBuffer === undefined)
        throw failure("unsupported");
    if (body === null)
        return cloudflareNonThenable(apply(byteBuffer, new NativeBytes(0), []));
    const lease = reserveCloudflareNative();
    if (lease === undefined)
        throw failure("unsupported");
    const ownership = createBoundaryDeferred();
    observeBoundary(ownership.promise, (safe) => {
        if (safe)
            releaseCloudflareNative(lease);
    }, () => { });
    let reader;
    try {
        reader = apply(getReader, body, [cloudflareByobOptions]);
    }
    catch {
        cancel(body, cancelStream, lease);
        throw failure("unsupported");
    }
    const chunks = [];
    let total = 0;
    let completed = false;
    let retirement = "unavailable";
    let unlocked = false;
    let failed = false;
    let caught;
    let deadline;
    try {
        deadline = createCloudflareDeadline();
        while (true) {
            const size = min(65_536, maximum - total + 1);
            const boxed = await deadline.run(() => apply(read, reader, [new NativeBytes(size)]));
            const result = boxed.value;
            if (typeof result !== "object" || result === null)
                throw failure("invalid");
            const done = descriptor(result, "done");
            if (done === undefined ||
                !hasOwn(done, "value") ||
                typeof done.value !== "boolean")
                throw failure("invalid");
            if (done.value) {
                completed = true;
                break;
            }
            const item = descriptor(result, "value");
            if (item === undefined || !hasOwn(item, "value") || chunks.length >= 4096)
                throw failure("invalid");
            let length;
            try {
                length = apply(byteLength, item.value, []);
            }
            catch {
                throw failure("invalid");
            }
            if (!isSafeInteger(length) ||
                length < 0 ||
                (!allowEmptyChunks && length === 0))
                throw failure("invalid");
            total += length;
            if (total > maximum)
                throw failure("large");
            // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the native typed-array getter above accepted this view.
            const chunk = new NativeBytes(item.value);
            const field = create(null);
            field.value = chunk;
            field.writable = true;
            field.enumerable = true;
            field.configurable = true;
            define(chunks, chunks.length, field);
        }
    }
    catch (error) {
        failed = true;
        caught = error;
        retirement = cancel(reader, cancelReader, lease, () => unlocked);
    }
    finally {
        deadline?.close();
    }
    try {
        apply(releaseLock, reader, []);
        unlocked = true;
    }
    catch { }
    if (!unlocked)
        quarantineCloudflareNative(lease);
    if (unlocked && (completed || retirement === "none"))
        ownership.resolve(true);
    if (failed) {
        if (isCloudflareNativeTimeout(caught))
            throw failure("timeout");
        throw caught;
    }
    if (!unlocked)
        throw failure("invalid");
    const result = new NativeBytes(total);
    let offset = 0;
    for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index];
        if (chunk === undefined)
            throw failure("invalid");
        apply(setBytes, result, [chunk, offset]);
        offset += apply(byteLength, chunk, []);
    }
    return cloudflareNonThenable(apply(byteBuffer, result, []));
}
//# sourceMappingURL=cloudflare-byte-stream.js.map