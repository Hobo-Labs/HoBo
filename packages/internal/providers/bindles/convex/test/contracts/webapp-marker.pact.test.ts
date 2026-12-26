import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import {
	convexApp,
	convexRootFromAnnotations,
	WEBAPP_META,
} from "../../src/index.js";

const marker = { framework: "convex", root: "apps/web" };

it("verifies the web app marker @hobo/bindles lowers into an annotation", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bindles-convex-pact-"));
	try {
		const provider = "@hobo/bindles-convex";
		const description = "The marker of a Convex web app";
		await new Pact({
			consumer: "@hobo/bindles",
			provider,
			dir,
			logLevel: "error",
		})
			.addAsynchronousInteraction()
			.expectsToReceive(description, (builder) =>
				builder.withJSONContent(marker),
			)
			.executeTest(
				v4SynchronousBodyHandler((message) => {
					expect(message).toEqual(marker);
					class App {}
					Object.defineProperty(App, WEBAPP_META, { value: message });
					const { resources } = bindle((b) => ({ web: b.web(App) }));
					expect(resources.web?.annotations).toContainEqual({
						provider: "hobo",
						option: "webapp",
						config: marker,
					});
					expect(
						convexRootFromAnnotations(resources.web?.annotations ?? []),
					).toBe("apps/web");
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
				[description]: async () =>
					Object.getOwnPropertyDescriptor(
						convexApp("  apps/web  "),
						WEBAPP_META,
					)?.value,
			},
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
