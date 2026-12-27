import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it, onTestFinished } from "vitest";
import { appCommands, readContributedApp } from "../src/index.js";

const file = readFileSync(
	path.join(
		import.meta.dirname,
		"../data-models/fixtures/valid/hello-card.json",
	),
	"utf8",
);

function card(text: string) {
	const check = readContributedApp(text);
	return check.ok
		? { id: check.app.id, ...appCommands(check.app, "hobo", "apps/hello") }
		: { problems: check.problems.map(({ path: at }) => at) };
}

it("gives a catalog the commands for an app or the fields to fix", async () => {
	const messages = {
		"an app card": {
			sent: () => card(file),
			expected: {
				id: "hello-card",
				start: "hobo up --cwd 'apps/hello/app'",
				remove: "hobo down --cwd 'apps/hello/app'",
			},
		},
		"a refused app": {
			sent: () => card("{}"),
			expected: { problems: ["/schemaVersion"] },
		},
	};
	const dir = await mkdtemp(path.join(tmpdir(), "contributed-app-pact-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const provider = "@hobo/manifest-contribution";
	const pact = new Pact({
		consumer: "hobo-app-catalog",
		provider,
		dir,
		logLevel: "error",
	});
	for (const [description, { expected }] of Object.entries(messages))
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
	const files = (await readdir(dir, { recursive: true })).filter((name) =>
		name.endsWith(".json"),
	);
	expect(files).toHaveLength(1);
	await new MessageProviderPact({
		provider,
		logLevel: "error",
		pactUrls: files.map((name) => path.join(dir, name)),
		messageProviders: Object.fromEntries(
			Object.entries(messages).map(([name, { sent }]) => [name, sent]),
		),
	}).verify();
});
