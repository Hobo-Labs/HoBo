import {
	checkPagerDutyConfig,
	type ParsedPagerDutyConfig,
} from "./_generated/cue/pagerduty/parse.js";

export const PAGERDUTY_ENV = Object.freeze({
	region: "HOBO_CD_PAGERDUTY_REGION",
	serviceId: "HOBO_CD_PAGERDUTY_SERVICE_ID",
	credentialRef: "HOBO_CD_PAGERDUTY_CREDENTIAL_REF",
	fromRef: "HOBO_CD_PAGERDUTY_FROM_REF",
});

export type PagerDutySelection =
	| Readonly<{ ok: true; value: ParsedPagerDutyConfig | undefined }>
	| Readonly<{ ok: false; message: string }>;

export function readPagerDutyConfig(
	env: Readonly<Record<string, string | undefined>>,
): PagerDutySelection {
	const read = (name: string) => env[name]?.trim() || undefined;
	const serviceId = read(PAGERDUTY_ENV.serviceId);
	const credentialRef = read(PAGERDUTY_ENV.credentialRef);
	const fromRef = read(PAGERDUTY_ENV.fromRef);
	const region = read(PAGERDUTY_ENV.region);
	if (!serviceId && !credentialRef && !fromRef && !region)
		return { ok: true, value: undefined };
	const checked = checkPagerDutyConfig({
		region: region ?? "us",
		serviceId,
		credentialRef,
		fromRef,
	});
	if (checked.ok) return { ok: true, value: checked.value };
	return {
		ok: false,
		message: `PagerDuty needs ${PAGERDUTY_ENV.serviceId}, and ${PAGERDUTY_ENV.credentialRef} and ${PAGERDUTY_ENV.fromRef} as owner://NAME; ${PAGERDUTY_ENV.region} is us or eu`,
	};
}
