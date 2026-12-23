import { deepFreeze } from "../parse-utils.js";

export type OfferingNegotiation = "prefer" | "require";

export type OfferingStability = "stable" | "preview" | "experimental";

export type OfferingFidelity = "real" | "simulated" | "mocked" | "camp-only";

// domain-view:
export interface ResourceOffering<Id extends string = string> {
	readonly id: Id;
	readonly stability: OfferingStability;
	readonly fidelity: OfferingFidelity;
	readonly features: readonly string[];
}

// domain-view:
export interface ResourceOfferingProfile<
	Id extends string = string,
	Provider extends string = string,
> {
	readonly provider: Provider;
	readonly offerings: readonly ResourceOffering<Id>[];
	readonly fallbacks: readonly Id[];
}

// domain-view:
export interface ResourceOfferingRequest<Id extends string = string> {
	readonly features?: readonly Id[];
	readonly negotiation?: OfferingNegotiation;
}

export type ResourceOfferingMatch<Id extends string = string> =
	| { readonly kind: "full"; readonly offerings: readonly Id[] }
	| {
			readonly kind: "partial";
			readonly offerings: readonly Id[];
			readonly missing: readonly Id[];
			readonly fallbacks: readonly Id[];
	  }
	| {
			readonly kind: "none";
			readonly missing: readonly Id[];
			readonly remediation: string;
	  };

export type ResourceOfferingResolveResult<
	Id extends string = string,
	Provider extends string = string,
> =
	| {
			readonly kind: "resolved";
			readonly provider: Provider;
			readonly strategy: readonly Id[];
			readonly match: ResourceOfferingMatch<Id>;
	  }
	| {
			readonly kind: "unresolved";
			readonly missing: readonly Id[];
			readonly remediation: string;
	  };

export function matchResourceOfferings<
	Id extends string,
	Provider extends string,
>(
	resourceClass: string,
	profile: ResourceOfferingProfile<Id, Provider>,
	request: ResourceOfferingRequest<Id> = {},
): ResourceOfferingMatch<Id> {
	const requested = request.features ?? [];
	if (requested.length === 0) {
		return {
			kind: "full",
			offerings: profile.offerings.map((entry) => entry.id),
		};
	}
	return request.negotiation === "require"
		? matchRequired(resourceClass, profile, requested)
		: matchPreferred(resourceClass, profile, requested);
}

function matchRequired<Id extends string, Provider extends string>(
	resourceClass: string,
	profile: ResourceOfferingProfile<Id, Provider>,
	requested: readonly Id[],
): ResourceOfferingMatch<Id> {
	const missing = requested.filter((id) => !guarantees(profile, id));
	if (missing.length === 0) return { kind: "full", offerings: requested };
	const shortfalls = missing.map((id) => describeShortfall(profile, id));
	return {
		kind: "none",
		missing,
		remediation: `provider ${profile.provider} lacks required ${resourceClass} offerings: ${shortfalls.join(", ")}`,
	};
}

function matchPreferred<Id extends string, Provider extends string>(
	resourceClass: string,
	profile: ResourceOfferingProfile<Id, Provider>,
	requested: readonly Id[],
): ResourceOfferingMatch<Id> {
	const native = new Set(profile.offerings.map((entry) => entry.id));
	const fallbacks = new Set(profile.fallbacks.filter((id) => !native.has(id)));
	const present = requested.filter((id) => native.has(id) || fallbacks.has(id));
	const missing = requested.filter((id) => !present.includes(id));
	const usedFallbacks = present.filter((id) => fallbacks.has(id));

	if (missing.length === 0 && usedFallbacks.length === 0) {
		return { kind: "full", offerings: present };
	}
	if (present.length === 0) {
		return {
			kind: "none",
			missing,
			remediation: `provider ${profile.provider} cannot satisfy ${resourceClass} offerings: ${missing.join(", ")}`,
		};
	}
	return {
		kind: "partial",
		offerings: present,
		missing,
		fallbacks: usedFallbacks,
	};
}

export function resolveResourceOfferings<
	Id extends string,
	Provider extends string,
>(
	resourceClass: string,
	profiles: readonly ResourceOfferingProfile<Id, Provider>[],
	request: ResourceOfferingRequest<Id> = {},
	options: {
		readonly defaultMissing?: readonly Id[];
	} = {},
): ResourceOfferingResolveResult<Id, Provider> {
	if (profiles.length === 0) {
		return {
			kind: "unresolved",
			missing: request.features ?? options.defaultMissing ?? [],
			remediation: `no ${resourceClass} provider profiles registered`,
		};
	}
	const requested = request.features ?? [];
	let closestMissing = requested;
	for (const profile of byStability(profiles, request)) {
		const match = matchResourceOfferings(resourceClass, profile, request);
		if (match.kind === "none") {
			if (match.missing.length < closestMissing.length) {
				closestMissing = match.missing;
			}
			continue;
		}
		const strategy =
			match.kind === "full"
				? match.offerings
				: [...match.offerings, ...match.fallbacks];
		return {
			kind: "resolved",
			provider: profile.provider,
			strategy: uniqueIds(strategy),
			match,
		};
	}
	const sources = uniqueIds(requested).map(
		(id) => `${id} from ${describeSources(profiles, id)}`,
	);
	return {
		kind: "unresolved",
		missing: closestMissing,
		remediation: `no registered provider satisfies the requested ${resourceClass} offerings: ${sources.join("; ")}`,
	};
}

function byStability<Id extends string, Provider extends string>(
	profiles: readonly ResourceOfferingProfile<Id, Provider>[],
	request: ResourceOfferingRequest<Id>,
): readonly ResourceOfferingProfile<Id, Provider>[] {
	const requested = request.features ?? [];
	if (request.negotiation !== "require" || requested.length === 0) {
		return profiles;
	}
	const reliesOnPreview = (profile: ResourceOfferingProfile<Id, Provider>) =>
		profile.offerings.some(
			(entry) => entry.stability !== "stable" && requested.includes(entry.id),
		);
	return [
		...profiles.filter((profile) => !reliesOnPreview(profile)),
		...profiles.filter(reliesOnPreview),
	];
}

function guarantees<Id extends string, Provider extends string>(
	profile: ResourceOfferingProfile<Id, Provider>,
	id: Id,
): boolean {
	return profile.offerings.some(
		(entry) =>
			entry.id === id &&
			entry.fidelity === "real" &&
			entry.stability !== "experimental",
	);
}

function describeSources<Id extends string, Provider extends string>(
	profiles: readonly ResourceOfferingProfile<Id, Provider>[],
	id: Id,
): string {
	const qualifying = profiles
		.filter((profile) => guarantees(profile, id))
		.map((profile) => profile.provider);
	if (qualifying.length > 0) return qualifying.join(" or ");
	const weaker = profiles.flatMap((profile) => {
		const reason = shortfallOf(profile, id);
		return reason === undefined ? [] : [`${profile.provider}: ${reason}`];
	});
	return weaker.length > 0
		? `no qualifying provider (${weaker.join(", ")})`
		: "no registered provider";
}

function describeShortfall<Id extends string, Provider extends string>(
	profile: ResourceOfferingProfile<Id, Provider>,
	id: Id,
): string {
	const reason = shortfallOf(profile, id);
	return reason === undefined ? id : `${id} (${reason})`;
}

function shortfallOf<Id extends string, Provider extends string>(
	profile: ResourceOfferingProfile<Id, Provider>,
	id: Id,
): string | undefined {
	const native = profile.offerings.find((entry) => entry.id === id);
	if (native !== undefined) {
		return native.fidelity === "real" ? native.stability : native.fidelity;
	}
	return profile.fallbacks.includes(id) ? "fallback only" : undefined;
}

function uniqueIds<Id extends string>(values: readonly Id[]): readonly Id[] {
	return deepFreeze([...new Set(values)]);
}
