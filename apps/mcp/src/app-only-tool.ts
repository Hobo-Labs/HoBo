import type { JsonObject, JsonValue } from "@hobo-labs/core/json";
import {
	authorizeForm,
	type FormAuthority,
	type FormGrant,
} from "./secret-capture/form-token.js";

declare const credentialChecked: unique symbol;

export type AppOnlyToolMeta = Readonly<{ [credentialChecked]: true }>;

export type ModelVisibleToolMeta = Readonly<{
	ui: Readonly<{ resourceUri: string; visibility?: never }>;
	"ui/resourceUri"?: string;
}>;

export type McpToolDefinition = Readonly<{
	name: string;
	title: string;
	description: string;
	inputSchema: JsonValue;
	_meta?: ModelVisibleToolMeta | AppOnlyToolMeta;
}>;

export type AppOnlyTool<Result> = Readonly<{
	definition: McpToolDefinition;
	call(args: JsonObject): Promise<Result>;
}>;

export type AppOnlyToolSpec<
	Owner extends Readonly<{ form: FormGrant }>,
	Result,
> = Readonly<{
	name: string;
	title: string;
	description: string;
	inputSchema: JsonValue;
	resourceUri: string;
	owners: (args: JsonObject) => Iterable<Owner>;
	credential: (args: JsonObject) => JsonValue | undefined;
	refuse: () => Result;
	handle: (
		authority: FormAuthority<Owner>,
		args: JsonObject,
	) => Promise<Result>;
}>;

export function appOnlyTool<
	Owner extends Readonly<{ form: FormGrant }>,
	Result,
>(spec: AppOnlyToolSpec<Owner, Result>): AppOnlyTool<Result> {
	const meta = {
		ui: { resourceUri: spec.resourceUri, visibility: ["app"] },
	};
	return {
		definition: {
			name: spec.name,
			title: spec.title,
			description: spec.description,
			inputSchema: spec.inputSchema,
			_meta: meta as typeof meta & AppOnlyToolMeta,
		},
		async call(args) {
			const presented = spec.credential(args);
			for (const owner of spec.owners(args)) {
				const authority = authorizeForm(owner, presented);
				if (authority !== undefined) return spec.handle(authority, args);
			}
			return spec.refuse();
		},
	};
}
