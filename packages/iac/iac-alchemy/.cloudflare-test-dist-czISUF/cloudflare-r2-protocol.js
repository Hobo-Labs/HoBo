import { readCloudflareByteStream } from "./cloudflare-byte-stream.js";
import { awaitCloudflareNative } from "./cloudflare-native-await.js";
export const CLOUDFLARE_R2_MAX_KEY_BYTES = 512;
export const CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES = 512;
export const CLOUDFLARE_R2_MAX_OBJECT_BYTES = 1_048_576;
export class CloudflareR2Error extends Error {
    code;
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.code = code;
        this.name = "CloudflareR2Error";
    }
}
export function withCloudflareR2Deadline(start, onTimeout, onLate) {
    return awaitCloudflareNative(start, onTimeout, onLate);
}
export function encodeCloudflareR2Key(key) {
    if (
    /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: callers cross the application runtime boundary. */
    typeof key !== "string" ||
        key.length === 0 ||
        key.length > CLOUDFLARE_R2_MAX_KEY_BYTES ||
        /[\p{Cc}]/u.test(key) ||
        new TextEncoder().encode(key).length > CLOUDFLARE_R2_MAX_KEY_BYTES)
        throw new CloudflareR2Error("R2_KEY_INVALID", "object key is outside the supported limits");
    try {
        return encodeURIComponent(key);
    }
    catch {
        throw new CloudflareR2Error("R2_KEY_INVALID", "object key must be valid Unicode");
    }
}
export function decodeCloudflareR2Key(input) {
    if (input === null || input.length > CLOUDFLARE_R2_MAX_KEY_BYTES * 3)
        throw new CloudflareR2Error("R2_KEY_INVALID", "object key is missing or too large");
    try {
        const value = decodeURIComponent(input);
        if (encodeCloudflareR2Key(value) !== input)
            throw new Error("noncanonical");
        return value;
    }
    catch {
        throw new CloudflareR2Error("R2_KEY_INVALID", "object key encoding is invalid");
    }
}
export function encodeCloudflareR2ContentType(value) {
    if (
    /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: metadata crosses the runtime boundary. */
    typeof value !== "string" ||
        value.length === 0 ||
        value.length > CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES ||
        !/^[\x20-\x7e]+$/u.test(value))
        throw new CloudflareR2Error("R2_CONTENT_TYPE_INVALID", "a bounded printable ASCII content type is required");
    return encodeURIComponent(value);
}
export function decodeCloudflareR2ContentType(input) {
    if (input === null || input.length > CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES * 3)
        throw new CloudflareR2Error("R2_CONTENT_TYPE_INVALID", "content type is missing or too large");
    try {
        const value = decodeURIComponent(input);
        if (encodeCloudflareR2ContentType(value) !== input)
            throw new Error("noncanonical");
        return value;
    }
    catch {
        throw new CloudflareR2Error("R2_CONTENT_TYPE_INVALID", "content type encoding is invalid");
    }
}
export function validCloudflareR2Digest(value) {
    /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: digest is supplied by the application or service. */
    return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}
export async function cloudflareR2Digest(bytes) {
    let input;
    try {
        if (!(bytes instanceof ArrayBuffer))
            throw new Error("not an ArrayBuffer");
        input = new DataView(bytes);
    }
    catch {
        throw new CloudflareR2Error("R2_OBJECT_INVALID", "a bounded object body is required");
    }
    if (input.byteLength > CLOUDFLARE_R2_MAX_OBJECT_BYTES)
        throw new CloudflareR2Error("R2_OBJECT_INVALID", "a bounded object body is required");
    try {
        const snapshot = new Uint8Array(bytes).slice().buffer;
        const digestResult = await withCloudflareR2Deadline(() => crypto.subtle.digest("SHA-256", snapshot));
        const digest = digestResult.value;
        if (!(digest instanceof ArrayBuffer) ||
            new DataView(digest).byteLength !== 32)
            throw new Error("invalid digest");
        return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    }
    catch {
        throw new CloudflareR2Error("R2_DIGEST_UNAVAILABLE", "the object digest could not be verified");
    }
}
export function readCloudflareR2Bytes(body) {
    return readCloudflareByteStream(body, CLOUDFLARE_R2_MAX_OBJECT_BYTES, false, (kind) => {
        if (kind === "unsupported")
            return new CloudflareR2Error("R2_STREAM_UNSUPPORTED", "a bounded byte stream is required");
        if (kind === "large")
            return new CloudflareR2Error("R2_OBJECT_TOO_LARGE", "object exceeds the supported size");
        if (kind === "timeout")
            return new CloudflareR2Error("R2_STREAM_TIMEOUT", "object stream timed out");
        return new CloudflareR2Error("R2_OBJECT_INVALID", "object stream is invalid");
    });
}
export function cloudflareR2Grant(allow, grantEpoch, bucketEpoch) {
    if (
    /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: epoch crosses the host authority boundary. */
    typeof grantEpoch !== "string" ||
        !/^sha256:[a-f0-9]{64}$/u.test(grantEpoch) ||
        /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: bucket identity crosses the host authority boundary. */
        typeof bucketEpoch !== "string" ||
        !/^sha256:[a-f0-9]{64}$/u.test(bucketEpoch) ||
        !Array.isArray(allow) ||
        allow.length === 0 ||
        allow.length > 3 ||
        Object.getOwnPropertySymbols(allow).length !== 0)
        throw new CloudflareR2Error("R2_GRANT_INVALID", "a host-issued epoch and explicit operation grant are required");
    const descriptors = Object.getOwnPropertyDescriptors(allow);
    const result = [];
    for (let index = 0; index < allow.length; index++) {
        const entry = descriptors[String(index)];
        if (entry === undefined ||
            !("value" in entry) ||
            !entry.enumerable ||
            !["read", "write", "delete"].includes(entry.value))
            throw new CloudflareR2Error("R2_GRANT_INVALID", "operation grant is invalid");
        result.push(entry.value);
    }
    if (Object.keys(descriptors).length !== allow.length + 1 ||
        new Set(result).size !== result.length)
        throw new CloudflareR2Error("R2_GRANT_INVALID", "operation grant is invalid");
    return Object.freeze({
        grantEpoch,
        bucketEpoch,
        allow: Object.freeze(result.sort()),
    });
}
export function cloudflareR2Option(grant) {
    if (
    /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: the target choice crosses an application boundary. */
    typeof grant !== "object" ||
        grant === null ||
        Array.isArray(grant) ||
        Object.getOwnPropertySymbols(grant).length !== 0)
        throw new CloudflareR2Error("R2_GRANT_INVALID", "a plain host grant is required");
    const values = Object.getOwnPropertyDescriptors(grant);
    const epoch = values.grantEpoch;
    const bucket = values.bucketEpoch;
    if (Object.keys(values).length !== 2 ||
        epoch === undefined ||
        !("value" in epoch) ||
        !epoch.enumerable ||
        bucket === undefined ||
        !("value" in bucket) ||
        !bucket.enumerable)
        throw new CloudflareR2Error("R2_GRANT_INVALID", "a plain host grant is required");
    const checked = cloudflareR2Grant(["read"], epoch.value, bucket.value);
    return Object.freeze({
        provider: "cloudflare",
        option: "bounded-r2",
        config: Object.freeze({
            grantEpoch: checked.grantEpoch,
            bucketEpoch: checked.bucketEpoch,
            runtime: "worker-js",
        }),
    });
}
//# sourceMappingURL=cloudflare-r2-protocol.js.map