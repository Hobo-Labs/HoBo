export type ProjectErrorCode =
	| "not-found"
	| "project-exists"
	| "project-archived"
	| "deletion-protected"
	| "deletion-running"
	| "other-holder"
	| "deployment-unreachable"
	| "busy"
	| "journal-invalid";

export class ProjectError extends Error {
	readonly code: ProjectErrorCode;
	constructor(code: ProjectErrorCode, message: string) {
		super(message);
		this.name = "ProjectError";
		this.code = code;
	}
}

export function unreadable(): ProjectError {
	return new ProjectError(
		"journal-invalid",
		"the project journal holds an event that does not apply",
	);
}
