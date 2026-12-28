import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import { relayConfigService } from "../../src/bindle.js";

const expected = {
	access: "read-only",
	holds: ["config-document", "secrets"],
	authentication: "workload-identity",
	refreshSeconds: 60,
};

it("verifies the relay contract for read-only configuration delivery", async () => {
	const dir = await mkdtemp(join(tmpdir(), "relay-config-"));
	try {
		const provider = "@hobo/ci";
		const description = "read-only configuration delivery";
		const pact = new Pact({
			consumer: "@hobo/relay",
			provider,
			dir,
			logLevel: "error",
		});
		await pact
			.addAsynchronousInteraction()
			.expectsToReceive(description, (builder) =>
				builder.withJSONContent(expected),
			)
			.executeTest(
				v4SynchronousBodyHandler((message) => {
					expect(message).toEqual(expected);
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
			messageProviders: {
				[description]: () => relayConfigService,
			},
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
