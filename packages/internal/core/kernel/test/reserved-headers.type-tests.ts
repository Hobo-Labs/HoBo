import {
	stripReservedHeaders,
	TrustedHeaders,
} from "../src/reserved-headers.js";

function forwardToPrivateHop(headers: TrustedHeaders): TrustedHeaders {
	return headers;
}

export function callerHeadersAreNotTrusted(caller: Request) {
	// @ts-expect-error
	forwardToPrivateHop(caller.headers);
	// @ts-expect-error
	forwardToPrivateHop(new Headers(caller.headers));
	// @ts-expect-error
	const forged = new TrustedHeaders();
	return [forged, forwardToPrivateHop(stripReservedHeaders(caller.headers))];
}
