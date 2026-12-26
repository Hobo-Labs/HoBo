import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import { connectorDefinition, defineConnector } from "@hobo/bindles/connector";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import { firecrawl } from "../../src/index.js";

const definition = {
	kind: "connector-definition",
	id: "firecrawl",
	origin: "https://api.firecrawl.dev",
	auth: {
		protocol: "auth.md",
		discovery: "https://www.firecrawl.dev/auth.md",
	},
	capabilities: ["search", "scrape", "map", "extract"],
} as const;

it("verifies the connector definition @hobo/bindles records for a Station", async () => {
	const provided = { ...connectorDefinition(firecrawl) };
	const dir = await mkdtemp(join(tmpdir(), "agents-firecrawl-pact-"));
	try {
		const provider = "@hobo/agents-firecrawl";
		const description = "The Firecrawl connector definition";
		await new Pact({
			consumer: "@hobo/bindles",
			provider,
			dir,
			logLevel: "error",
		})
			.addAsynchronousInteraction()
			.expectsToReceive(description, (builder) =>
				builder.withJSONContent(definition),
			)
			.executeTest(
				v4SynchronousBodyHandler((message) => {
					expect(message).toEqual(definition);
					const { connectors } = bindle((b) => {
						b.connector(defineConnector(definition)).allow("search");
						return { api: b.api() };
					});
					expect(connectors).toEqual({
						firecrawl: {
							kind: "connector",
							name: "firecrawl",
							target: "firecrawl",
							origin: "https://api.firecrawl.dev",
							auth: {
								protocol: "auth.md",
								discovery: "https://www.firecrawl.dev/auth.md",
							},
							allow: ["search"],
						},
					});
				}),
			);
		const files = (await readdir(dir, { recursive: true })).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		await new MessageProviderPact({
			provider,
			logLevel: "error",
			pactUrls: files.map((file) => join(dir, file)),
			messageProviders: { [description]: async () => provided },
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
