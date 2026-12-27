import { appendFileSync, readFileSync } from "node:fs";
import { camp } from "@hobo/camps";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { empty } from "effect/Layer";

const provider = new URL("./provider.jsonl", import.meta.url);
function providerWrites() {
	try {
		return readFileSync(provider, "utf8").trim().split("\n").map(JSON.parse);
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
}
export const writes = [];
export const state = { substitute: false, mismatch: false, builds: 0 };

export function fault(kind, enabled) {
	if (kind === "substitute") state.substitute = enabled;
	else if (kind === "mismatch") state.mismatch = enabled;
	else throw new Error("Unexpected fault");
}
function register(name, provider, env) {
	const bindings = [
		{
			profile: "runtime.web/v1",
			productId: `${provider}.web/v1`,
			properties: { resource: `${name}-web` },
		},
		{
			profile: "runtime.container/v1",
			productId: `${provider}.container/v1`,
			properties: { resource: `${name}-api` },
		},
		{
			profile: "data/v1",
			productId: `${provider}.data/v1`,
			properties: { accountId: "owner", resourceId: `${name}-db` },
		},
	];
	return registerProviderYard(
		yard(name, { provider, regions: ["local"], camps: [camp(env)], bindings }),
		{
			providers: () => empty,
			mappings: {
				container: {
					build() {
						state.builds++;
						throw new Error("No builds");
					},
				},
				data: {
					build() {
						throw new Error("No data builds");
					},
				},
			},
		},
	);
}
const yards = [
	register("north", "jade", "staging"),
	register("south", "oak", "production"),
];
export const station = defineStation("team", {
	yards,
	isolation: { tenant: "local" },
});
export const junctions = [junction("shop-link", { yards })];
export const deliveries = yards.flatMap((yard) =>
	yard.bindings
		.filter(({ profile }) => profile.startsWith("runtime."))
		.map(({ productId, properties }) => ({
			yard,
			productId,
			mode: "prebuilt",
			kinds: [productId.endsWith(".web/v1") ? "static" : "oci"],
			projectionDigest: async ({ artifactDigest }) =>
				state.substitute ? `sha256:${"9".repeat(64)}` : artifactDigest,
			prepare(release) {
				const physicalId = properties.resource;
				const { artifactDigest, build, image, app } = release;
				return {
					observe: async () => {
						const write = providerWrites().findLast(
							(entry) => entry.physicalId === physicalId,
						);
						if (state.migrating?.() === build && write?.build !== build) return;
						const prior = write && {
							physicalId,
							artifactDigest: write.artifactDigest,
							ready: true,
						};
						if (state.mismatch && prior)
							return { ...prior, physicalId: "unexpected" };
						return prior;
					},
					apply: async () => {
						const write = {
							physicalId,
							artifactDigest,
							build,
							image,
							files: [...app.files.keys()],
						};
						appendFileSync(provider, `${JSON.stringify(write)}\n`);
						writes.push(write);
						return physicalId;
					},
				};
			},
		})),
);
