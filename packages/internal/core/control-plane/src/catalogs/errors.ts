export type CatalogErrorCode =
	| "entry-not-found"
	| "entry-changed"
	| "id-taken"
	| "content-invalid"
	| "busy"
	| "journal-invalid";

export class CatalogError extends Error {
	readonly code: CatalogErrorCode;
	constructor(code: CatalogErrorCode, message: string) {
		super(message);
		this.name = "CatalogError";
		this.code = code;
	}
}

export function unreadable(): CatalogError {
	return new CatalogError(
		"journal-invalid",
		"the catalog journal holds an event that does not apply",
	);
}
