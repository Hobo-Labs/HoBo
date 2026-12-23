import type { JsonObject } from "@hobo-labs/core/json";
import {
	type AppOnlyToolSpec,
	appOnlyTool,
	type McpToolDefinition,
} from "../src/app-only-tool.js";
import type {
	FormAuthority,
	FormGrant,
} from "../src/secret-capture/form-token.js";

type Owner = Readonly<{ id: string; form: FormGrant }>;

declare const owner: Owner;
declare const spec: AppOnlyToolSpec<Owner, string>;
declare function deliver(
	authority: FormAuthority<Owner>,
	args: JsonObject,
): Promise<string>;

const listed = {
	name: "submit",
	title: "Submit",
	description: "The form's own tool.",
	inputSchema: {},
};

export function onlyTheConstructorDeclaresAnAppOnlyTool() {
	const checked: McpToolDefinition = appOnlyTool(spec).definition;
	const modelVisible: McpToolDefinition = {
		...listed,
		_meta: { ui: { resourceUri: "ui://hobo/form" } },
	};
	const unchecked: McpToolDefinition = {
		...listed,
		// @ts-expect-error
		_meta: { ui: { resourceUri: "ui://hobo/form", visibility: ["app"] } },
	};
	return [checked, modelVisible, unchecked];
}

export function anAppOnlyToolNamesItsCredentialAndItsOwners() {
	const { credential, owners, ...rest } = spec;
	// @ts-expect-error
	appOnlyTool<Owner, string>({ ...rest, owners });
	// @ts-expect-error
	appOnlyTool<Owner, string>({ ...rest, credential });
	return appOnlyTool<Owner, string>({ ...rest, credential, owners });
}

export function aHandlerRunsOnlyOnACheckedCredential(args: JsonObject) {
	// @ts-expect-error
	return deliver({ owner }, args);
}
