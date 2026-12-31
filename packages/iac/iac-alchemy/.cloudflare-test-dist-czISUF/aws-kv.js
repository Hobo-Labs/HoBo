/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-reflect-apply -- SAFETY: runtime options and byte buffers cross a host boundary and require intrinsic validation before use. */
import { types } from "node:util";
import * as DynamoDB from "@distilled.cloud/aws/dynamodb";
import { createAwsRuntimeBoundary } from "./aws-runtime-boundary.js";
import { acceptSynchronousTrue } from "./synchronous-result.js";
export const AWS_KV_MAX_KEY_BYTES = 2048;
export const AWS_KV_MAX_VALUE_BYTES = 256 * 1024;
export const AWS_KV_MAX_IN_FLIGHT = 32;
export const AWS_KV_DEADLINE_MS = 10_000;
const apply = Reflect.apply;
const includes = Array.prototype.includes;
const push = Array.prototype.push;
const regexExec = RegExp.prototype.exec;
const descriptor = Object.getOwnPropertyDescriptor;
const own = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const getPrototype = Object.getPrototypeOf;
const isArray = Array.isArray;
const isProxy = types.isProxy;
const tablePattern = /^[-A-Za-z0-9_.]{3,255}$/u;
const regionPattern = /^[a-z0-9-]{3,63}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const define = Object.defineProperty;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get;
const byteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get;
const byteBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get;
export class AwsKvError extends Error {
    code;
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.code = code;
        this.name = "AwsKvError";
    }
}
function ownData(value, keys) {
    if (!value || typeof value !== "object" || isProxy(value) || isArray(value))
        return false;
    const prototype = getPrototype(value);
    if ((prototype !== Object.prototype && prototype !== null) ||
        ownKeys(value).length !== keys.length)
        return false;
    for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        if (!key)
            return false;
        const field = descriptor(value, key);
        if (!field || !own(field, "value") || !field.enumerable)
            return false;
    }
    return true;
}
function matches(pattern, value) {
    return apply(regexExec, pattern, [value]) !== null;
}
export function createAwsDynamoKvStore(options) {
    if (!ownData(options, ["grant", "verify", "layer"]))
        throw new AwsKvError("AWS_KV_GRANT_INVALID", "invalid table grant");
    const { grant: input, verify, layer } = options;
    if (!ownData(input, [
        "tableName",
        "region",
        "resourceEpoch",
        "grantEpoch",
        "allow",
    ]) ||
        typeof verify !== "function" ||
        isProxy(verify) ||
        typeof input.tableName !== "string" ||
        typeof input.region !== "string" ||
        typeof input.resourceEpoch !== "string" ||
        typeof input.grantEpoch !== "string" ||
        !matches(tablePattern, input.tableName) ||
        !matches(regionPattern, input.region) ||
        !matches(digestPattern, input.resourceEpoch) ||
        !matches(digestPattern, input.grantEpoch) ||
        !isArray(input.allow) ||
        isProxy(input.allow) ||
        getPrototype(input.allow) !== Array.prototype ||
        input.allow.length < 1 ||
        input.allow.length > 3 ||
        ownKeys(input.allow).length !== input.allow.length + 1)
        throw new AwsKvError("AWS_KV_GRANT_INVALID", "invalid table grant");
    const allow = [];
    for (let index = 0; index < input.allow.length; index++) {
        const field = descriptor(input.allow, String(index));
        if (!field ||
            !own(field, "value") ||
            !field.enumerable ||
            (field.value !== "get" &&
                field.value !== "set" &&
                field.value !== "delete") ||
            apply(includes, allow, [field.value]))
            throw new AwsKvError("AWS_KV_GRANT_INVALID", "invalid table grant");
        apply(push, allow, [field.value]);
    }
    const grant = Object.freeze({
        tableName: input.tableName,
        region: input.region,
        resourceEpoch: input.resourceEpoch,
        grantEpoch: input.grantEpoch,
        allow: Object.freeze(allow),
    });
    const authorized = (op, key) => {
        try {
            return (apply(includes, grant.allow, [op]) &&
                acceptSynchronousTrue(verify(grant, op, key)));
        }
        catch {
            return false;
        }
    };
    const keyOf = (key) => {
        if (typeof key !== "string" ||
            !key ||
            key.length > AWS_KV_MAX_KEY_BYTES ||
            new TextEncoder().encode(key).length > AWS_KV_MAX_KEY_BYTES)
            throw new AwsKvError("AWS_KV_KEY_INVALID", "key is outside the DynamoDB limits");
        try {
            encodeURIComponent(key);
        }
        catch {
            throw new AwsKvError("AWS_KV_KEY_INVALID", "key must be valid Unicode");
        }
        return key;
    };
    const boundary = createAwsRuntimeBoundary({
        layer,
        authorize: authorized,
        denied: () => new AwsKvError("AWS_KV_DENIED", "operation is not authorized"),
        capacity: () => new AwsKvError("AWS_KV_CAPACITY", "too many outstanding calls"),
        unavailable: (op) => new AwsKvError(op === "get"
            ? "AWS_KV_READ_UNAVAILABLE"
            : "AWS_KV_MUTATION_OUTCOME_UNKNOWN", op === "get"
            ? "read failed"
            : "mutation may have taken effect; reconcile before retry"),
    });
    const perform = boundary.run;
    const beforeReturn = boundary.beforeReturn;
    const get = async (key) => {
        const checkedKey = keyOf(key);
        const result = (await perform("get", checkedKey, DynamoDB.getItem({
            TableName: grant.tableName,
            region: grant.region,
            Key: { pk: { S: checkedKey } },
            ConsistentRead: true,
        }))).value;
        if (result.Item === undefined) {
            beforeReturn("get", checkedKey);
            return undefined;
        }
        const item = result.Item;
        if (Object.keys(item).length !== 2 ||
            item.pk?.S !== key ||
            !(item.value?.B instanceof Uint8Array) ||
            item.value.B.byteLength > AWS_KV_MAX_VALUE_BYTES)
            throw new AwsKvError("AWS_KV_READ_UNAVAILABLE", "stored value is not representable");
        const value = new Uint8Array(item.value.B);
        define(value, "then", { value: undefined });
        beforeReturn("get", checkedKey);
        return value;
    };
    return Object.freeze({
        get,
        async exists(key) {
            const present = (await get(key)) !== undefined;
            beforeReturn("get", key);
            return present;
        },
        async set(entry) {
            if (!ownData(entry, ["key", "value"]) ||
                !(entry.value instanceof Uint8Array) ||
                types.isProxy(entry.value) ||
                !byteLength ||
                !byteOffset ||
                !byteBuffer)
                throw new AwsKvError("AWS_KV_VALUE_INVALID", "value is outside the DynamoDB limits");
            let value;
            try {
                const length = Reflect.apply(byteLength, entry.value, []);
                const offset = Reflect.apply(byteOffset, entry.value, []);
                const buffer = Reflect.apply(byteBuffer, entry.value, []);
                if (length > AWS_KV_MAX_VALUE_BYTES || !(buffer instanceof ArrayBuffer))
                    throw new Error("invalid bytes");
                value = new Uint8Array(new Uint8Array(buffer, offset, length));
            }
            catch {
                throw new AwsKvError("AWS_KV_VALUE_INVALID", "value is outside the DynamoDB limits");
            }
            const checkedKey = keyOf(entry.key);
            await perform("set", checkedKey, DynamoDB.putItem({
                TableName: grant.tableName,
                region: grant.region,
                Item: { pk: { S: checkedKey }, value: { B: value } },
            }));
            beforeReturn("set", checkedKey);
        },
        async delete(key) {
            const checkedKey = keyOf(key);
            await perform("delete", checkedKey, DynamoDB.deleteItem({
                TableName: grant.tableName,
                region: grant.region,
                Key: { pk: { S: checkedKey } },
            }));
            beforeReturn("delete", checkedKey);
        },
    });
}
//# sourceMappingURL=aws-kv.js.map