import {
	createCloudflareD1DocumentExecutor,
	type CloudflareD1DocumentDatabase,
} from "../../src/cloudflare-d1-document.js";

export default {
	async fetch(_request: Request, env: { DB: CloudflareD1DocumentDatabase }) {
		let allowed = true;
		const executor = createCloudflareD1DocumentExecutor({
			database: env.DB,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: (claim) => allowed && claim.database === env.DB,
		});
		await executor.initialize();
		await executor.transact([
			{ key: "first", value: "one" },
			{ key: "second", value: "two" },
		]);
		const first = await executor.get("first");
		const second = await executor.get("second");
		allowed = false;
		let denied = false;
		try {
			await executor.get("first");
		} catch (error) {
			denied =
				error instanceof Error && "code" in error && error.code === "denied";
		}
		return Response.json({ first, second, denied });
	},
};
