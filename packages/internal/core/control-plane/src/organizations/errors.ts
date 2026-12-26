export type OrganizationErrorCode =
	| "not-found"
	| "forbidden"
	| "name-taken"
	| "last-owner"
	| "workspace-in-use"
	| "project-unavailable"
	| "person-erased"
	| "busy"
	| "journal-invalid";

export class OrganizationError extends Error {
	readonly code: OrganizationErrorCode;
	constructor(code: OrganizationErrorCode, message: string) {
		super(message);
		this.name = "OrganizationError";
		this.code = code;
	}
}

export type MembershipErrorCode =
	| "not-a-member"
	| "already-a-member"
	| "invitation-unavailable";

export class MembershipError extends Error {
	readonly code: MembershipErrorCode;
	constructor(code: MembershipErrorCode, message: string) {
		super(message);
		this.name = "MembershipError";
		this.code = code;
	}
}

export function unreadable(): OrganizationError {
	return new OrganizationError(
		"journal-invalid",
		"the organization journal holds an event that does not apply",
	);
}
