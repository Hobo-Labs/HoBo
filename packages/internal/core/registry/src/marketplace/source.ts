import {
	createBoundedFetchTransport,
	type HttpTransport,
	type JsonValue,
} from "@hobo/core";
import { isLoopbackHost } from "@hobo/core/loopback";

export const LISTINGS_PATH = "/.well-known/hobo-registry/listings.json";

const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

export type ListingSource = () => Promise<JsonValue>;

export function httpListingSource(
	registry: string,
	transport: HttpTransport = createBoundedFetchTransport({ fetchImpl: fetch }),
): ListingSource {
	const url = new URL(LISTINGS_PATH, registry);
	const local =
		url.protocol === "http:" && isLoopbackHost(url.host, Number(url.port));
	if (url.protocol !== "https:" && !local)
		throw new Error("The registry needs an HTTPS address");
	if (url.username !== "" || url.password !== "")
		throw new Error("The registry address must not hold credentials");
	return async () => {
		const { status, body } = await transport({
			method: "GET",
			url: url.href,
			headers: { accept: "application/json" },
			timeoutMs: TIMEOUT_MS,
			maxResponseBytes: MAX_BYTES,
		});
		if (status !== 200) throw new Error(`the registry answered HTTP ${status}`);
		return JSON.parse(body) as JsonValue;
	};
}
