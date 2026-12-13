import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { createWorkerd } from "./workerd.js";

it("routes a declared notification dependency to the workerd email binding", async () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const directory = await mkdtemp(join(tmpdir(), "hobo-cf-notification-app-"));
	try {
		await Effect.runPromise(
			Bundle.build(
				{
					input: join(
						root,
						"test/fixtures/cloudflare-notification-workerd-app.ts",
					),
					platform: "node",
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: directory,
					format: "esm",
					entryFileNames: "main.js",
					codeSplitting: false,
				},
			),
		);
		const workerd = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			email: {
				send_email: [
					{
						name: "HOBO_NOTIFY_mail",
						allowed_sender_addresses: ["sender@example.com"],
						destination_address: "recipient@example.com",
					},
				],
			},
			modules: [
				{
					type: "ESModule",
					path: "entry.js",
					contents: "import app from './app.js'; export default app;",
				},
				{
					type: "ESModule",
					path: "app.js",
					contents: await readFile(join(directory, "main.js"), "utf8"),
				},
			],
		});
		try {
			const response = await workerd.dispatchFetch("https://app.test/");
			expect(await response.json()).toMatchObject({
				status: "accepted",
				attemptId: "abcdefghijklmnop",
				receipt: expect.any(String),
			});
			const denied = await workerd.dispatchFetch("https://app.test/deny");
			expect(await denied.json()).toEqual({
				status: "rejected",
				code: "unauthorized",
			});
		} finally {
			await workerd.dispose();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
