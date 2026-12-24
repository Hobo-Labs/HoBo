import type { ContinuousDelivery, PlacementSubject } from "@hobo/cd-core";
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

const refusedAs = async <T>(read: () => Promise<T>, otherwise: T) => {
	try {
		return await read();
	} catch {
		return otherwise;
	}
};

export function parseFanoutCost<T>(input: T): FanoutCostAuthority {
	const declared = authority.parse(input);
	const { quote, budget, entitlement } = declared;
	return {
		quote: (request) =>
			refusedAs(
				async () => quoted.parse(await quote.call(declared, request)),
				undefined,
			),
		budget: (stationId) =>
			refusedAs(
				async () => funded.parse(await budget.call(declared, stationId)),
				undefined,
			),
		...(entitlement && {
			entitlement: (stationId) =>
				refusedAs(
					async () =>
						entitled.parse(await entitlement.call(declared, stationId)),
					0,
				),
		}),
	};
}

export async function unpricedFanouts(
	pipelines: Pick<ContinuousDelivery["pipelines"], "list">,
): Promise<string[]> {
	return (await pipelines.list()).flatMap(({ name, nodes }) =>
		nodes
			.filter(({ placement }) => placement !== "")
			.map((node) => `${name}/${node.name}`),
	);
}

export const FANOUT_COST_REMEDIATION =
	"Export fanoutCost, with quote and budget functions, from one module that --yard or HOBO_CD_TOPOLOGY loads into this process; see One definition, many Camps in apps/cli/CD.md.";
