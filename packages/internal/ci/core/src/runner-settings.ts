import { z } from "zod";
import type { Account } from "./_generated/ci_pb.js";

const Restrictions = z.object({
	integrations: z.array(
		z.object({
			provider: z.string(),
			enabled: z.boolean().optional(),
			runsOn: z.array(z.string()),
			organization: z.string().optional(),
		}),
	),
	disconnected: z.array(z.string()),
});
export function configuredRunnerLabels(
	settings: z.infer<typeof Restrictions>,
	repository: string,
) {
	const owner = repository.split("/")[0]?.toLowerCase();
	const labels = new Map<string, string[]>();
	for (const entry of settings.integrations) {
		const list = labels.get(entry.provider) ?? [];
		if (
			entry.enabled &&
			(!entry.organization || entry.organization.toLowerCase() === owner)
		)
			list.push(...entry.runsOn);
		labels.set(entry.provider, list);
	}
	for (const key of settings.disconnected) labels.set(key, []);
	return labels;
}

export function accountForRepository(
	account: Account,
	body: string | undefined,
	repository: string,
): Account {
	if (body === undefined) return account;
	const labels = configuredRunnerLabels(
		Restrictions.parse(JSON.parse(body)),
		repository,
	);
	const offers = account.offers.map((offer) => {
		const allowed = labels.get(offer.provider);
		return !allowed || allowed.includes(offer.runsOn)
			? offer
			: { ...offer, enabled: false };
	});
	return { ...account, offers };
}
