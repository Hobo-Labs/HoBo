import { checkReservedHeaderName } from "./_generated/cue/data_models/parse.js";

const strippedByBoundary = Symbol("strippedByBoundary");

export class TrustedHeaders extends Headers {
	readonly #origin: typeof strippedByBoundary;

	constructor(origin: typeof strippedByBoundary) {
		super();
		this.#origin = origin;
	}

	static carries(headers: Headers): headers is TrustedHeaders {
		return #origin in headers && headers.#origin === strippedByBoundary;
	}
}

export type NodeHeaderRecord = Readonly<
	Record<string, string | readonly string[] | undefined>
>;

export type CallerHeaders =
	| Headers
	| readonly (readonly [string, string])[]
	| NodeHeaderRecord;

export function isReservedHeaderName(name: string): boolean {
	return checkReservedHeaderName(name.toLowerCase()).ok;
}

function callerHeaderEntries(
	caller: CallerHeaders,
): readonly (readonly [string, string])[] {
	if (caller instanceof Headers) return [...caller.entries()];
	if (Array.isArray(caller)) return caller;
	return Object.entries(caller).flatMap(([name, value]) =>
		value === undefined
			? []
			: (Array.isArray(value) ? value : [value]).map(
					(item): readonly [string, string] => [name, item],
				),
	);
}

export function stripReservedHeaders(
	caller: CallerHeaders | undefined,
): TrustedHeaders {
	const trusted = new TrustedHeaders(strippedByBoundary);
	for (const [name, value] of caller === undefined
		? []
		: callerHeaderEntries(caller)) {
		if (!isReservedHeaderName(name)) trusted.append(name, value);
	}
	return trusted;
}

export function mintReservedHeaders(
	caller: CallerHeaders | undefined,
	minted: Readonly<Record<string, string>>,
): TrustedHeaders {
	const trusted = stripReservedHeaders(caller);
	for (const [name, value] of Object.entries(minted)) trusted.set(name, value);
	return trusted;
}
