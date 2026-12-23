import type { PlacementSubject } from "@hobo/cd-core";
import type { FanoutCostAuthority } from "@hobo/cd-core/compose";
import { z } from "zod";

export const UNRESTRICTED_SUBJECT: PlacementSubject = Object.freeze({
	classifications: [],
	residency: [],
});

const amount = z.number().nonnegative();
const authority = z.strictObject({
	quote: z.custom<FanoutCostAuthority["quote"]>(
		(value) => value instanceof Function,
	),
	budget: z.custom<FanoutCostAuthority["budget"]>(
		(value) => value instanceof Function,
	),
	entitlement: z
		.custom<NonNullable<FanoutCostAuthority["entitlement"]>>(
			(value) => value instanceof Function,
		)
		.optional(),
});

const quoted = amount.optional().catch(undefined);
const funded = z
	.object({ limit: amount, used: amount })
	.optional()
	.catch(undefined);
const entitled = z.int().nonnegative().optional().catch(0);

export function parseFanoutCost<T>(input: T): FanoutCostAuthority {
	const { quote, budget, entitlement } = authority.parse(input);
	return {
		quote: async (request) => quoted.parse(await quote(request)),
		budget: async (stationId) => funded.parse(await budget(stationId)),
		...(entitlement && {
			entitlement: async (stationId) =>
				entitled.parse(await entitlement(stationId)),
		}),
	};
}
