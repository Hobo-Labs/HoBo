export const ESCALATION_FAILURES = Object.freeze({
	"escalation-no-responder": {
		remediation:
			"The rotation has nobody on call. Fix the schedule at the rotation source; the escalation retries on the next tick.",
	},
	"escalation-undeliverable": {
		remediation:
			"The page receiver rejected every responder, so nobody was paged. Check the receiver's service, its sender and that the responders can be paged; the escalation keeps trying until one page is accepted.",
	},
	"escalation-advance-failed": {
		remediation:
			"One or more open escalations could not advance. Check the rotation source, the page receiver and their credentials; every open escalation is retried.",
	},
} as const);

export type EscalationFailureCode = keyof typeof ESCALATION_FAILURES;

export class EscalationError extends Error {
	readonly code: EscalationFailureCode;
	readonly remediation: string;
	constructor(
		code: EscalationFailureCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(`${code}: ${message}`, options);
		this.name = "EscalationError";
		this.code = code;
		this.remediation = ESCALATION_FAILURES[code].remediation;
	}
}
