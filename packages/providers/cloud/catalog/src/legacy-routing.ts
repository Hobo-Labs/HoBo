import { parseRoutingProvider } from "@hobo/core";
import type { StoredRoutingProvider } from "./_generated/routing_pb.js";

const historicalProviderIds = new Map<number | string, string>(
	["simple", "cloudflare", "funnel", "vercel", "lakebed", "other"].flatMap(
		(id, index): [number | string, string][] => [
			[index + 1, id],
			[`PROVIDER_KIND_${id.toUpperCase()}`, id],
		],
	),
);

type StoredProvider = Readonly<
	Partial<Pick<StoredRoutingProvider, "providerId" | "legacyProvider">>
>;

export function resolveLegacyRoutingProvider(
	record: StoredProvider & { readonly provider?: number | string },
): string {
	const code = record.provider ?? record.legacyProvider;
	if (code === undefined || code === 0 || code === "PROVIDER_KIND_UNSPECIFIED")
		return parseRoutingProvider(record.providerId);
	const id = historicalProviderIds.get(code);
	if (!id) throw new TypeError("Unrecognized legacy routing provider");
	if (record.providerId && record.providerId !== id)
		throw new TypeError("Conflicting routing provider IDs");
	return id;
}
