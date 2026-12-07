/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters */
import { types } from "node:util";
import * as Effect from "effect/Effect";
import {
	type AlchemySourceClaim,
	type AlchemySourceResource,
	alchemySourceFor,
} from "./source-fence.js";
import { acceptSynchronousTrue } from "./synchronous-result.js";

export interface AlchemyRuntimeEffectClaim {
	readonly source: AlchemySourceClaim;
	readonly path: readonly string[];
	readonly fingerprint: string;
	readonly effect: object;
}
export interface AlchemyRuntimeEffectProof {
	/** A host-computed digest of the program and its captured environment. */
	readonly fingerprint: string;
	/** Reauthenticate the exact effect, its captures, and fingerprint on every call. */
	readonly verify: (claim: AlchemyRuntimeEffectClaim) => boolean;
}
export interface CapturedAlchemyRuntimeEffect {
	readonly claim: AlchemyRuntimeEffectClaim;
	readonly verify: () => boolean;
}
const effects = new WeakMap<object, readonly CapturedAlchemyRuntimeEffect[]>();
function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = Object.getOwnPropertyDescriptor(value, key);
	return field && Object.hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
function at(resource: AlchemySourceResource, path: readonly string[]): unknown {
	// Alchemy exposes resources through its own proxy; plan inspection already
	// reads Props through that proxy after the source binding is registered.
	let value: unknown = (resource as AlchemySourceResource & { Props: unknown })
		.Props;
	for (let index = 0; index < path.length; index++) {
		const key = path[index];
		if (key === undefined) return undefined;
		value = own(value, key);
	}
	return value;
}
export function registerAlchemyRuntimeEffect(
	resource: AlchemySourceResource,
	path: readonly string[],
	proof: AlchemyRuntimeEffectProof,
): void {
	const source = alchemySourceFor(resource);
	if (
		!source ||
		!Array.isArray(path) ||
		types.isProxy(path) ||
		Object.getPrototypeOf(path) !== Array.prototype ||
		path.length < 1 ||
		path.length > 8 ||
		Reflect.ownKeys(path).length !== path.length + 1 ||
		typeof proof !== "object" ||
		proof === null ||
		types.isProxy(proof)
	)
		throw new TypeError("alchemy_runtime_effect.invalid");
	const captured: string[] = [];
	for (let index = 0; index < path.length; index++) {
		const part = own(path, String(index));
		if (
			typeof part !== "string" ||
			part.length < 1 ||
			part.length > 200 ||
			/[\p{Cc}]/u.test(part)
		)
			throw new TypeError("alchemy_runtime_effect.invalid");
		captured.push(part);
	}
	const fingerprint = own(proof, "fingerprint");
	const verify = own(proof, "verify");
	const value = at(resource, captured);
	if (
		typeof fingerprint !== "string" ||
		!/^sha256:[a-f0-9]{64}$/u.test(fingerprint) ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		!Effect.isEffect(value)
	)
		throw new TypeError("alchemy_runtime_effect.invalid");
	const previous = effects.get(resource) ?? [];
	if (
		previous.length >= 64 ||
		previous.some(
			(entry) =>
				entry.claim.effect === value ||
				(entry.claim.path.length === captured.length &&
					entry.claim.path.every((part, index) => captured[index] === part)),
		)
	)
		throw new TypeError("alchemy_runtime_effect.duplicate");
	const claim: AlchemyRuntimeEffectClaim = Object.freeze({
		source: source.claim,
		path: Object.freeze(captured),
		fingerprint,
		effect: value,
	});
	const check = () => {
		try {
			return (
				alchemySourceFor(resource) === source &&
				at(resource, claim.path) === value &&
				acceptSynchronousTrue(verify(claim)) &&
				alchemySourceFor(resource) === source &&
				at(resource, claim.path) === value
			);
		} catch {
			return false;
		}
	};
	if (!check()) throw new TypeError("alchemy_runtime_effect.unverified");
	effects.set(
		resource,
		Object.freeze([...previous, Object.freeze({ claim, verify: check })]),
	);
}
export function alchemyRuntimeEffectsFor(
	resource: AlchemySourceResource,
): readonly CapturedAlchemyRuntimeEffect[] {
	return effects.get(resource) ?? [];
}
