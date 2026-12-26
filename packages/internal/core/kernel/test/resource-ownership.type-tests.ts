import type { AuthorizedCall, OwnedResource } from "../src/index.js";

declare const owned: OwnedResource;

export const PROVEN: readonly AuthorizedCall[] = [
	{ method: "GET" },
	{ method: "POST", authority: "create" },
	{ method: "PUT", authority: owned },
	{ method: "DELETE", authority: owned },
];

// @ts-expect-error
export const UNPROVEN_DELETE: AuthorizedCall = { method: "DELETE" };

export const CREATING_DELETE: AuthorizedCall = {
	method: "DELETE",
	// @ts-expect-error
	authority: "create",
};

// @ts-expect-error
export const UNPROVEN_UPDATE: AuthorizedCall = { method: "PATCH" };

// @ts-expect-error
export const LOOKALIKE: OwnedResource = { physicalId: "arn:uploads" };
