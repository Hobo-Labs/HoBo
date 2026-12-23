import { guideElement } from "./guide-element.js";
import { type HostingNeeds, regions } from "./live/hosting-needs.js";
import { isProvider } from "./live/types.js";

const dollars = (input: HTMLInputElement) =>
	String(Number(input.valueAsNumber.toFixed(2)));

export function needsForm(dialog: HTMLElement) {
	const fields = guideElement<HTMLFieldSetElement>(dialog, "[data-needs]");
	const limit = guideElement<HTMLInputElement>(fields, "[name=hosting-limit]");
	const region = guideElement<HTMLSelectElement>(
		fields,
		"[name=hosting-region]",
	);
	const connected = guideElement<HTMLInputElement>(
		fields,
		"[name=connected-only]",
	);
	const provider = guideElement<HTMLSelectElement>(
		fields,
		"[name=credit-provider]",
	);
	const amount = guideElement<HTMLInputElement>(fields, "[name=credit-amount]");
	const expires = guideElement<HTMLInputElement>(
		fields,
		"[name=credit-expires]",
	);
	const credit = guideElement<HTMLElement>(fields, "[data-credit]");

	function show(needs: HostingNeeds | undefined) {
		fields.hidden = fields.disabled = !needs;
		if (!needs) return;
		limit.value = needs.limit;
		region.value = needs.region;
		connected.checked = needs.connectedOnly;
		provider.value = needs.credit?.provider ?? "";
		amount.value = needs.credit?.amount ?? "";
		expires.value = needs.credit?.expires ?? "";
	}
	function read(): HostingNeeds | undefined {
		const holder = isProvider(provider.value) ? provider.value : undefined;
		credit.hidden = !holder;
		amount.disabled = expires.disabled = !holder;
		const place = regions.find((name) => name === region.value);
		if (fields.disabled || !place) return;
		if (
			![limit, amount, expires].every(
				(input) => input.disabled || input.validity.valid,
			)
		)
			return;
		return {
			limit: dollars(limit),
			region: place,
			connectedOnly: connected.checked,
			credit: holder && {
				provider: holder,
				amount: dollars(amount),
				expires: expires.value,
			},
		};
	}
	return {
		show,
		read,
		enable(open: boolean) {
			fields.hidden = fields.disabled = !open;
		},
	};
}
