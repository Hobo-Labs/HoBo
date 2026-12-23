import {
	type ConnectorDefinition,
	type ConnectorSymbol,
	defineConnector,
} from "@hobo/bindles/connector";

const definition = {
	kind: "connector-definition",
	id: "firecrawl",
	origin: "https://api.firecrawl.dev",
	auth: {
		protocol: "auth.md",
		discovery: "https://www.firecrawl.dev/auth.md",
	},
	capabilities: ["search", "scrape", "map", "extract"],
} as const satisfies ConnectorDefinition;

export const firecrawl: ConnectorSymbol<typeof definition> =
	defineConnector(definition);

export const HOBO_CONNECTOR_FIRECRAWL_PACKAGE = "@hobo/agents-firecrawl";
