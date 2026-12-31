import { createHmac, createSecretKey } from "node:crypto";
import { types as utilTypes } from "node:util";
import * as Redacted from "effect/Redacted";
import { acceptSynchronousTrue } from "./synchronous-result.js";
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const getOwnDescriptors = Object.getOwnPropertyDescriptors;
const getOwnSymbols = Object.getOwnPropertySymbols;
const getPrototype = Object.getPrototypeOf;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const secretKeyPrototype = getPrototype(createSecretKey(Buffer.alloc(32)));
const redactedPrototype = getPrototype(Redacted.make(""));
const applyHostVerifier = Reflect.apply;
const secretKeyType = getOwnDescriptor(getPrototype(secretKeyPrototype), "type")?.get;
const secretKeySize = getOwnDescriptor(secretKeyPrototype, "symmetricKeySize")?.get;
const hasOwnDescriptor = Object.hasOwn;
const isProxy = utilTypes.isProxy;
const isKeyObject = utilTypes.isKeyObject;
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply -- SAFETY: host capabilities and Redacted values cross an untrusted JavaScript boundary and are inspected before use; Reflect.apply avoids a mutable function.call property. */
function field(value, key) {
    const descriptor = getOwnDescriptor(value, key);
    if (descriptor === undefined ||
        !hasOwnDescriptor(descriptor, "value") ||
        !descriptor.enumerable)
        throw new Error("invalid secret authority");
    return descriptor.value;
}
function bounded(value, maximum) {
    return (typeof value === "string" &&
        value.length > 0 &&
        value.length <= maximum &&
        value.trim() === value &&
        !/[\p{Cc}\uD800-\uDFFF]/u.test(value) &&
        Buffer.byteLength(value, "utf8") <= maximum);
}
function plain(value) {
    if (typeof value !== "object" ||
        value === null ||
        isProxy(value) ||
        isArray(value))
        return false;
    const prototype = getPrototype(value);
    return prototype === Object.prototype || prototype === null;
}
export function captureAlchemySecretFingerprint(input) {
    if (!plain(input))
        throw new Error("invalid secret authority");
    const key = field(input, "key");
    const epoch = field(input, "epoch");
    const proofRef = field(input, "proofRef");
    const verify = field(input, "verify");
    if (typeof key !== "object" ||
        key === null ||
        isProxy(key) ||
        !isKeyObject(key) ||
        getPrototype(key) !== secretKeyPrototype ||
        hasOwnDescriptor(key, "type") ||
        hasOwnDescriptor(key, "symmetricKeySize") ||
        typeof secretKeyType !== "function" ||
        typeof secretKeySize !== "function" ||
        applyHostVerifier(secretKeyType, key, []) !== "secret" ||
        applyHostVerifier(secretKeySize, key, []) < 32 ||
        applyHostVerifier(secretKeySize, key, []) > 64 ||
        !bounded(epoch, 200) ||
        !bounded(proofRef, 200) ||
        typeof verify !== "function" ||
        isProxy(verify))
        throw new Error("invalid secret authority");
    return Object.freeze({
        key,
        epoch,
        proofRef,
        verify: (claim) => acceptSynchronousTrue(applyHostVerifier(verify, input, [claim])),
    });
}
export function captureAlchemySecretScope(input) {
    if (!plain(input))
        throw new Error("invalid secret scope");
    const tenantId = field(input, "tenantId");
    const targetId = field(input, "targetId");
    const stackName = field(input, "stackName");
    const stage = field(input, "stage");
    if (!bounded(tenantId, 200) ||
        !bounded(targetId, 200) ||
        !bounded(stackName, 602) ||
        !bounded(stage, 200))
        throw new Error("invalid secret scope");
    return Object.freeze({ tenantId, targetId, stackName, stage });
}
export function captureAlchemySecrets(input) {
    if (!plain(input))
        throw new Error("invalid secret authority");
    const resourceId = field(input, "resourceId");
    const resourceType = field(input, "resourceType");
    if (!bounded(resourceId, 200) || !bounded(resourceType, 200))
        throw new Error("invalid secret resource");
    return Object.freeze({
        scope: captureAlchemySecretScope(field(input, "scope")),
        fingerprint: captureAlchemySecretFingerprint(field(input, "fingerprint")),
        domain: "prior-state",
        resourceId,
        resourceType,
    });
}
export function captureAlchemyPlanSecrets(scope, fingerprint) {
    return Object.freeze({
        scope: captureAlchemySecretScope(scope),
        fingerprint: captureAlchemySecretFingerprint(fingerprint),
        domain: "plan",
        resourceId: "",
        resourceType: "",
    });
}
export function secretResourceDomain(context, domain, resourceId, resourceType) {
    return context === undefined
        ? undefined
        : Object.freeze({ ...context, domain, resourceId, resourceType });
}
export function verifyAlchemySecrets(context) {
    try {
        return (context.fingerprint.verify(Object.freeze({
            ...context.scope,
            key: context.fingerprint.key,
            epoch: context.fingerprint.epoch,
            proofRef: context.fingerprint.proofRef,
            domain: context.domain,
            resourceId: context.resourceId,
            resourceType: context.resourceType,
        })) === true);
    }
    catch {
        return false;
    }
}
export function isAlchemyRedacted(value) {
    return !isProxy(value) && getPrototype(value) === redactedPrototype;
}
export function fingerprintAlchemyRedacted(value, context, path) {
    try {
        if (!isAlchemyRedacted(value) || getOwnSymbols(value).length !== 0)
            throw new Error("invalid secret");
        const descriptors = getOwnDescriptors(value);
        const keys = objectKeys(descriptors);
        if (keys.some((key) => key !== "label"))
            throw new Error("invalid secret");
        const label = hasOwnDescriptor(descriptors, "label")
            ? descriptors.label
            : undefined;
        if (label !== undefined &&
            (!hasOwnDescriptor(label, "value") ||
                !label.enumerable ||
                typeof label.value !== "string" ||
                label.value.length > 200 ||
                /[\uD800-\uDFFF]/u.test(label.value) ||
                Buffer.byteLength(label.value, "utf8") > 200))
            throw new Error("invalid secret");
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the prototype and data properties were checked, and Redacted.value verifies Effect's private WeakMap.
        const secret = Redacted.value(value);
        if (typeof secret !== "string" ||
            secret.length > 4096 ||
            /[\uD800-\uDFFF]/u.test(secret) ||
            Buffer.byteLength(secret, "utf8") > 4096)
            throw new Error("invalid secret");
        const prefix = JSON.stringify([
            "hobo.alchemy.redacted.v1",
            context.scope.tenantId,
            context.scope.targetId,
            context.scope.stackName,
            context.scope.stage,
            context.fingerprint.epoch,
            context.domain,
            context.resourceId,
            context.resourceType,
            path,
            label === undefined ? null : label.value,
        ]);
        return `hmac-sha256:${createHmac("sha256", context.fingerprint.key).update(prefix).update("\0").update(secret, "utf8").digest("hex")}`;
    }
    catch {
        throw new Error("redacted value cannot be safely identified");
    }
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
//# sourceMappingURL=secret-fingerprint.js.map