const { createPrivateKey, createPublicKey, sign } = await import("node:crypto");
const { fileURLToPath } = await import("node:url");
const {
	CUSTODY_ROLES,
	createEventStoreMigrationJournal,
	encodeRecordKey,
	evaluateCustodyPath,
	parseCanonicalRecord,
	parseCustodyPath,
	parseDatasetSchema,
	upsertMutation,
} = await import("@hobo/data-core");
const { yardBindingRowKey } = await import("@hobo/manifest-bindings");
const local = (name) => new URL(`./${name}`, import.meta.url);
const saved = (name) => {
	try {
		return readFileSync(local(name), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
};
state.migrating = () => saved("migrating-build");
const receiver = createPrivateKey(readFileSync(local("receiver.pem"), "utf8"));
const operationReceivers = new Map([
	["station-receiver", createPublicKey(receiver)],
]);
const { createSqliteEngine } = await import("@hobo/data-sqlite");
const { createRuntimeLocalEventStore } = await import("@hobo/runtime-local");
const engines = ["source", "target"].map((name) =>
	createSqliteEngine({
		path: fileURLToPath(local(`${name}.sqlite`)),
		operationReceivers,
	}),
);
const store = createRuntimeLocalEventStore({
	dataDir: fileURLToPath(local("migration-journal")),
});
const [north, south] = yards;
const endpoint = (yard, engine) => {
	const row = yard.bindings.find(({ profile }) => profile === "data/v1");
	return {
		yard: yard.name,
		provider: yard.providerId,
		...row.properties,
		bindingKey: yardBindingRowKey(row),
		engine,
	};
};
const from = endpoint(north, engines[0]);
const schema = parseDatasetSchema({
	name: "orders",
	keyFields: ["id"],
	fields: [{ name: "id", type: "string", nullable: false }],
});
await engines[0].datasets.ensureDataset(schema);
if (!saved("seeded")) {
	const row = parseCanonicalRecord(schema, { id: "first" });
	await engines[0].records.write({
		dataset: schema.name,
		mutations: [upsertMutation("local", encodeRecordKey(schema, row), row)],
	});
	appendFileSync(local("seeded"), "yes");
}
const custody = parseCustodyPath({
	points: CUSTODY_ROLES.map((role) => ({
		id: role,
		role,
		region: "eu-west-1",
		protections: [],
		...(!["source", "target", "event-log", "target-event-log"].includes(
			role,
		) && { retainUntil: new Date(Date.now() + 86_400_000).toISOString() }),
	})),
});
export const migrations = [
	{
		id: "orders-move",
		tenant: "local",
		station: "team",
		junction: "shop-link",
		bindle: "shop",
		sourceCampId: "north/staging",
		campId: "south/production",
		schema,
		journal: createEventStoreMigrationJournal(store, {
			tenant: "local",
			actor: { kind: "service", id: "operator" },
		}),
		expectedGeneration: 0,
		receiverKeyId: "station-receiver",
		source: from,
		target: endpoint(south, engines[1]),
		acquire: async ({ requestDigest }) => ({
			verify: async () => ({ locked: true, funded: true, requestDigest }),
			observeSource: async () => {
				const { yard, provider, accountId, resourceId } = from;
				return { yard, provider, accountId, resourceId };
			},
			signReceipt: async (payload) =>
				sign(null, Buffer.from(payload), receiver).toString("base64url"),
			release: async () => {},
		}),
		revalidate() {},
		policy: () =>
			evaluateCustodyPath({
				path: custody,
				policy: { classification: "public" },
				now: new Date().toISOString(),
			}),
		soakDecision: () => saved("soak-decision") ?? "finalize",
	},
];
