import {
	DocumentRecordAccessDenied,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import {
	type CloudflareD1DocumentDatabase,
	createCloudflareD1DocumentExecutor,
	createCloudflareD1DocumentScope,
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
		const scope = createCloudflareD1DocumentScope({
			graph: {
				bindleName: "shop",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "web",
						declaredAllow: [],
						dependsOn: ["data"],
					},
					records: {
						name: "records",
						kind: "data",
						declaredAllow: ["read", "write"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "records" }],
			},
			resourceName: "records",
			database: env.DB,
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyStorage: (claim) => claim.database === env.DB,
			verifyRecords: (claim) =>
				claim.database === env.DB &&
				claim.grant.resourceName === "records" &&
				claim.request.keys.every((key) => key.tenant === "tenant-a"),
		});
		await scope.initialize();
		const schema = parseDatasetSchema({
			name: "orders",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		await scope.datasets.ensureDataset(schema);
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		await scope.records.write({
			dataset: "orders",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		const scoped = await scope.records.read({
			dataset: "orders",
			tenant: "tenant-a",
			key,
		});
		let outsideDenied = false;
		try {
			await scope.records.read({ dataset: "orders", tenant: "tenant-b", key });
		} catch (error) {
			outsideDenied = error instanceof DocumentRecordAccessDenied;
		}
		scope.revoke();
		let revoked = false;
		try {
			await scope.records.read({ dataset: "orders", tenant: "tenant-a", key });
		} catch (error) {
			revoked = error instanceof DocumentRecordAccessDenied;
		}
		const attempted = new Set<string>();
		const nested: Promise<void>[] = [];
		const reentrant = createCloudflareD1DocumentExecutor({
			database: env.DB,
			maxInFlight: 1,
			timeoutMs: 5000,
			verify: ({ operation, phase }) => {
				if (operation === "initialize" && !attempted.has(phase)) {
					attempted.add(phase);
					const call = reentrant.initialize();
					void call.catch(() => {});
					nested.push(call);
				}
				return true;
			},
		});
		await reentrant.initialize();
		const reentrantCodes = await Promise.all(
			nested.map(async (call) => {
				try {
					await call;
					return "unexpected-success";
				} catch (error) {
					return error instanceof Error && "code" in error
						? error.code
						: "error";
				}
			}),
		);
		let prepares = 0;
		let elapsed = 0;
		let checksum = 0;
		const deadline = createCloudflareD1DocumentExecutor({
			database: {
				prepare(query) {
					prepares++;
					return env.DB.prepare(query);
				},
				batch: (statements) => env.DB.batch(statements),
			},
			maxInFlight: 1,
			timeoutMs: 50,
			verify: ({ operation, phase }) => {
				if (operation === "initialize" && phase === "dispatch") {
					const start = performance.now();
					for (let i = 0; i < 100_000_000; i++) checksum += i % 7;
					elapsed = performance.now() - start;
				}
				return true;
			},
		});
		let deadlineCode: unknown;
		try {
			await deadline.initialize();
		} catch (error) {
			deadlineCode =
				error instanceof Error && "code" in error ? error.code : "error";
		}
		return Response.json({
			first,
			second,
			denied,
			scoped,
			outsideDenied,
			revoked,
			reentrantCodes,
			deadlineCode,
			deadlineElapsed: elapsed >= 50,
			deadlinePrepares: prepares,
			checksum,
		});
	},
};
