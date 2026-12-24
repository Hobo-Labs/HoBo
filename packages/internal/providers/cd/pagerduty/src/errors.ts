export const PAGERDUTY_FAILURES = Object.freeze({
	"pagerduty-credential-unavailable": {
		remediation:
			"The owner store did not return a token for the configured reference. Check HOBO_CD_PAGERDUTY_CREDENTIAL_REF and HOBO_CD_PAGERDUTY_FROM_REF.",
	},
	"pagerduty-unauthorized": {
		remediation:
			"PagerDuty refused the API key or the From user. Use a key that can read on-calls and write incidents, and the email address of a user in the account.",
	},
	"pagerduty-rate-limited": {
		remediation:
			"PagerDuty limited the request rate. The next attempt follows on a later tick; look for other users of the same key.",
	},
	"pagerduty-unavailable": {
		remediation:
			"PagerDuty did not answer or reported a server error. The request is repeated with the same incident key.",
	},
	"pagerduty-request-refused": {
		remediation:
			"PagerDuty refused the request. Check that the service and the escalation policy exist in the configured region.",
	},
	"pagerduty-response-invalid": {
		remediation:
			"PagerDuty answered in a shape the adapter does not know. Compare the response with the current REST API reference.",
	},
} as const);

export type PagerDutyFailureCode = keyof typeof PAGERDUTY_FAILURES;

export class PagerDutyError extends Error {
	readonly code: PagerDutyFailureCode;
	readonly remediation: string;
	readonly status: number | undefined;
	constructor(code: PagerDutyFailureCode, message: string, status?: number) {
		super(`${code}: ${message}`);
		this.name = "PagerDutyError";
		this.code = code;
		this.remediation = PAGERDUTY_FAILURES[code].remediation;
		this.status = status;
	}
}
