// `componentResolvers`: loaded hobo:resolver components as ordinary
// @hobo/core `ResourceResolver`s, one per resource class (product). This is
// the only seam the rest of HoBo sees — the reconciler, the hosting
// transition coordinator and the resolver registry treat a component like an
// in-tree resolver. Requests are re-parsed with `parseResolveRequest` and
// outcomes with `parseResolveOutcome`, so the core credential screen runs on
// both sides of every call.
//
// Fleet and policy (D22, D25): `observe` returns a @hobo/cd
// `ResourceObservation` whose attributes are trimmed to the Camp's declared
// observe_fields and the class's own, whose `retained` lists the class's
// retained fields, and whose drift excludes retained fields — a component's
// retained field is never reported as drift.
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	type ResourceObservation,
	ResourceObservationSchema,
} from "@hobo/cd-core";
import {
	canonicalJson,
	claimOwnership,
	type HttpTransport,
	type MutationAuthority,
	type OwnedResource,
	parseResolveOutcome,
	parseResolveRequest,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
} from "@hobo/core";
import { compareCodeUnits } from "@hobo/core/order";
import { ResolverComponentError } from "./errors.js";
import {
	AbiError,
	liftInstances,
	liftNull,
	liftOutcome,
	liftReadResult,
	liftResult,
	lower,
} from "./guest/abi.js";
import type {
	WitReadResult,
	WitResolveOutcome,
	WitResolveRequest,
	WitResult,
} from "./guest/types.js";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonText,
} from "./json.js";
import {
	type ComponentResourceClass,
	CREDENTIAL_FIELD_PATTERN,
} from "./manifest.js";
import type { LoadedResolverComponent } from "./runtime.js";

export const MAX_ATTRIBUTE_BYTES = 16 * 1024;

export interface ComponentInstanceRef {
	readonly logicalId: string;
	readonly physicalId: string;
}

/** A `ResourceResolver` backed by a component, with the fleet extras. */
export interface ComponentResourceResolver extends ResourceResolver {
	readonly component: Readonly<{
		id: string;
		version: string;
		wasmDigest: string;
		manifestDigest: string;
		signedBy: string;
	}>;
	readonly resourceClass: ComponentResourceClass;
	/** Read + trim + retained + drift, as a reconcile observation entry. */
	observe(
		request: ResolveRequest,
		transport: HttpTransport,
		observeFields: readonly string[],
	): Promise<ResourceObservation | undefined>;
	/** Enumerate the instances the provider holds for this product. */
	instances(
		transport: HttpTransport,
		credentialRef: string,
	): Promise<readonly ComponentInstanceRef[]>;
}

export interface ComponentResolversOptions {
	readonly components: readonly LoadedResolverComponent[];
}

const COMPONENT_RESOLVERS = new WeakSet<ResourceResolver>();

/** Is this resolver backed by a hobo:resolver component? */
export function isComponentResolver(
	resolver: ResourceResolver,
): resolver is ComponentResourceResolver {
	return COMPONENT_RESOLVERS.has(resolver);
}

/**
 * The host adapter: every loaded component's resource classes as
 * `ResourceResolver`s, ordered by product id (never load order).
 */
export function componentResolvers(
	options: ComponentResolversOptions,
): readonly ResourceResolver[] {
	const resolvers: ResourceResolver[] = [];
	for (const component of options.components) {
		for (const resourceClass of component.classes) {
			const resolver = componentResolver(component, resourceClass);
			COMPONENT_RESOLVERS.add(resolver);
			resolvers.push(resolver);
		}
	}
	return Object.freeze(
		resolvers.sort((left, right) =>
			compareCodeUnits(left.productId, right.productId),
		),
	);
}

function componentResolver(
	component: LoadedResolverComponent,
	resourceClass: ComponentResourceClass,
): ComponentResourceResolver {
	const verified = component.verified;
	const manifest = verified.manifest;
	const productId = resourceClass.productId;

	const parse = (request: ResolveRequest): ResolveRequest => {
		const parsed = parseResolveRequest(requestJson(request));
		if (parsed.ref.productId !== productId)
			throw new ResolverComponentError(
				"component.guest-unsupported",
				`request for ${parsed.ref.productId} routed to ${productId}`,
				manifest.id,
				productId,
			);
		return parsed;
	};

	const toWit = (parsed: ResolveRequest): WitResolveRequest => ({
		ref: {
			slot: parsed.ref.slot,
			productId: parsed.ref.productId,
			logicalId: parsed.ref.logicalId,
			physicalId: parsed.ref.physicalId ?? null,
		},
		desiredJson: canonicalJson(parsed.desired),
		observedJson:
			parsed.observed === undefined ? null : canonicalJson(parsed.observed),
		credentialRef: parsed.credentialRef,
		owner: parsed.owner ?? null,
	});

	const withoutProof = (parsed: ResolveRequest): WitResolveRequest => {
		const wit = toWit(parsed);
		return {
			...wit,
			ref: { ...wit.ref, physicalId: null },
			observedJson: null,
			owner: null,
		};
	};

	const call = async <T>(
		operation: "reconcile" | "read" | "delete",
		request: WitResolveRequest,
		transport: HttpTransport,
		authority: MutationAuthority,
		liftOk: (value: JsonValue | undefined) => T,
	): Promise<T> => {
		const raw = await component.invoke(operation, lower(request), {
			productId,
			transport,
			credentialRef: request.credentialRef,
			authority,
		});
		return unwrap(liftOrRefuse(raw, liftOk, operation), operation);
	};

	const find = (request: ResolveRequest, transport: HttpTransport) =>
		call("read", withoutProof(request), transport, "observe", liftReadResult);

	const claim = (
		request: ResolveRequest,
		found: WitReadResult,
	): OwnedResource =>
		claimOwnership(request, {
			label: `${productId} resource`,
			name: found.outcome.physicalId,
			physicalId: found.outcome.physicalId,
			evidence:
				found.owner === null
					? { kind: "recorded-id" }
					: { kind: "mark", field: "owner", value: found.owner },
		});

	const reconcileOwned = async (
		request: ResolveRequest,
		transport: HttpTransport,
		owned: OwnedResource | undefined,
	): Promise<WitResolveOutcome> => {
		const outcome = await call(
			"reconcile",
			toWit(request),
			transport,
			owned ?? "create",
			liftOutcome,
		);
		if (owned !== undefined && outcome.physicalId !== owned.physicalId)
			throw new ResolverError(
				"RESOLVER_OWNERSHIP_UNPROVEN",
				`${productId} was allowed to change ${JSON.stringify(owned.physicalId)} but reported ${JSON.stringify(outcome.physicalId)}. HoBo did not record that resource; requests the component already sent are not undone. Fix the component so that reconcile keeps the id read reported`,
				productId,
			);
		return outcome;
	};

	const observeOwned = async (
		request: ResolveRequest,
		transport: HttpTransport,
	): Promise<WitReadResult | null> => {
		const found = await find(request, transport);
		if (found !== null && request.owner !== undefined) claim(request, found);
		return found;
	};

	const unwrap = <T>(result: WitResult<T>, operation: string): T => {
		if ("ok" in result) return result.ok;
		throw new ResolverComponentError(
			result.err.tag === "rejected"
				? "component.guest-rejected"
				: "component.guest-unsupported",
			`${operation}: ${result.err.val}`,
			manifest.id,
			productId,
		);
	};

	const liftOrRefuse = <T>(
		raw: JsonValue,
		liftOk: (value: JsonValue | undefined) => T,
		operation: string,
	): WitResult<T> => {
		try {
			return liftResult(raw, liftOk);
		} catch (error) {
			throw new ResolverComponentError(
				"component.output-unparseable",
				`${operation}: ${error instanceof AbiError ? error.message : "value outside the WIT contract"}`,
				manifest.id,
				productId,
			);
		}
	};

	const toOutcome = (outcome: WitResolveOutcome): ResolveOutcome => {
		let outputs: JsonValue;
		try {
			outputs = parseJsonText(outcome.outputsJson);
		} catch {
			throw new ResolverComponentError(
				"component.output-unparseable",
				"outputs-json is not JSON",
				manifest.id,
				productId,
			);
		}
		return parseResolveOutcome({
			contract: RESOLVER_CONTRACT,
			action: outcome.action,
			physicalId: outcome.physicalId,
			outputs,
			diagnostics: [...outcome.diagnostics],
		});
	};

	const resolver: ComponentResourceResolver = {
		providerId: manifest.providerId,
		productId,
		...(resourceClass.directives.length > 0
			? { directives: resourceClass.directives }
			: undefined),
		component: Object.freeze({
			id: manifest.id,
			version: manifest.version,
			wasmDigest: verified.wasmDigest,
			manifestDigest: verified.manifestDigest,
			signedBy: verified.signedBy,
		}),
		resourceClass,
		async reconcile(request, transport) {
			const parsed = parse(request);
			const found = await find(parsed, transport);
			const owned = found === null ? undefined : claim(parsed, found);
			return toOutcome(await reconcileOwned(parsed, transport, owned));
		},
		async delete(request, transport) {
			const parsed = parse(request);
			const found = await find(parsed, transport);
			if (found === null) return;
			const owned = claim(parsed, found);
			const wit = withoutProof(parsed);
			await call(
				"delete",
				{ ...wit, ref: { ...wit.ref, physicalId: owned.physicalId } },
				transport,
				owned,
				liftNull,
			);
		},
		async read(request, transport) {
			const result = await observeOwned(parse(request), transport);
			return result === null ? undefined : toOutcome(result.outcome);
		},
		async observe(request, transport, observeFields) {
			const parsed = parse(request);
			const result = await observeOwned(parsed, transport);
			if (result === null) return undefined;
			const outcome = toOutcome(result.outcome);
			return observation({
				request: parsed,
				outcome,
				attributes: result.attributes,
				resourceClass,
				observeFields,
			});
		},
		async instances(transport, credentialRef) {
			const raw = await component.invoke(
				"instances",
				lower({ productId, credentialRef }),
				{ productId, transport, credentialRef, authority: "observe" },
			);
			return unwrap(liftOrRefuse(raw, liftInstances, "instances"), "instances");
		},
	};
	return Object.freeze(resolver);
}

interface ObservationInput {
	readonly request: ResolveRequest;
	readonly outcome: ResolveOutcome;
	readonly attributes: readonly (readonly [string, string])[];
	readonly resourceClass: ComponentResourceClass;
	readonly observeFields: readonly string[];
}

/**
 * Build the observation entry: attributes trimmed to the declared fields and
 * bounded, retained fields listed, drift computed with retained fields and
 * directives excluded.
 */
export function observation(input: ObservationInput): ResourceObservation {
	const declared = new Set(input.resourceClass.observeFields);
	const wanted = [...new Set(input.observeFields)].filter((field) =>
		declared.has(field),
	);
	const attributes: Array<[string, string]> = [];
	let bytes = 0;
	for (const [name, value] of [...input.attributes].sort((left, right) =>
		compareCodeUnits(left[0], right[0]),
	)) {
		if (!wanted.includes(name) || CREDENTIAL_FIELD_PATTERN.test(name)) continue;
		const size = Buffer.byteLength(name) + Buffer.byteLength(value);
		if (bytes + size > MAX_ATTRIBUTE_BYTES) continue;
		bytes += size;
		attributes.push([name, value]);
	}
	const retained = input.resourceClass.retainedFields;
	const drifted = driftedFields(
		input.request.desired,
		input.outcome.outputs,
		new Set([...retained, ...input.resourceClass.directives]),
	);
	return create(ResourceObservationSchema, {
		resource: input.request.ref.logicalId,
		physicalId: input.outcome.physicalId,
		outputsHash: `sha256:${createHash("sha256").update(canonicalJson(input.outcome.outputs)).digest("hex")}`,
		healthy: true,
		driftKind: drifted.length === 0 ? "" : `modified:${drifted.join(",")}`,
		kind: input.resourceClass.productId,
		classification: "",
		attributes: Object.fromEntries(attributes),
		retained: [...retained],
	});
}

/**
 * Top-level desired keys whose observed value differs, minus `excluded`.
 * A key the component did not report is not drift here (the read may not
 * surface it); the reconciler's in-tree comparison covers the plan.
 */
export function driftedFields(
	desired: JsonObject,
	observed: JsonObject,
	excluded: ReadonlySet<string>,
): readonly string[] {
	const fields: string[] = [];
	const entries = Object.entries(desired).sort(([left], [right]) =>
		compareCodeUnits(left, right),
	);
	const reported = new Map(Object.entries(observed));
	for (const [key, wanted] of entries) {
		if (excluded.has(key) || !reported.has(key)) continue;
		if (
			canonicalJson(wanted ?? null) !== canonicalJson(reported.get(key) ?? null)
		)
			fields.push(key);
	}
	return Object.freeze(fields);
}

function requestJson(request: ResolveRequest): JsonValue {
	const ref: JsonObject = {
		slot: request.ref.slot,
		productId: request.ref.productId,
		logicalId: request.ref.logicalId,
		...(request.ref.physicalId === undefined
			? undefined
			: { physicalId: request.ref.physicalId }),
	};
	const out: JsonObject = {
		ref,
		desired: isJsonObject(request.desired) ? request.desired : {},
		...(request.observed === undefined
			? undefined
			: { observed: request.observed }),
		credentialRef: request.credentialRef,
		...(request.owner === undefined ? undefined : { owner: request.owner }),
		...(request.imports === undefined
			? undefined
			: { imports: [...request.imports] }),
	};
	return out;
}
