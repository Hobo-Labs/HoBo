const SCHEMA_TOOLS_OUTPUT =
	/^(?:packages\/internal\/(?:providers\/)?[^/]+\/[^/]+|packages\/[^/]+|apps\/[^/]+|examples\/[^/]+|tools\/[^/]+)\/src\/_generated\//;

export function isSchemaToolsOutput(file: string): boolean {
	return SCHEMA_TOOLS_OUTPUT.test(file);
}
