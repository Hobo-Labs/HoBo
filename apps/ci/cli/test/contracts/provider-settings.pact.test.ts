import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import { relayConfig } from "../../src/config/relay.js";

const expected = {
	HOBO_CI_GITHUB_APP_ID: "camp-value",
	HOBO_CI_GITHUB_APP_CLIENT_ID: "camp-value",
	HOBO_CI_GITHUB_APP_PRIVATE_KEY: "bound-resource",
	HOBO_CI_WEBHOOK_SECRET: "bound-resource",
	HOBO_CI_GITHUB_APP_CLIENT_SECRET: "bound-resource",
};

function sources() {
	return Object.fromEntries(
		Object.keys(expected).map((name) => {
			const field = relayConfig.fields[name];
			expect(field?.defaultValue).toBeUndefined();
			expect(field?.sensitivity).toBe(
				field?.source === "camp-value" ? "public" : "sensitive",
			);
			return [name, field?.source];
		}),
	);
}

it("verifies the relay contract for provider setting sources", async () => {
	const dir = await mkdtemp(join(tmpdir(), "relay-config-"));
	try {
		const provider = "@hobo/ci-cli";
		const description = "provider setting sources";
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
				[description]: () => sources(),
			},
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
