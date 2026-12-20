import { join } from "node:path";
import { camp } from "@hobo/camps";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseLease } from "@hobo/cd-core/feed";
import { releaseTargetId } from "@hobo/cd-core/promotion";
import { junction } from "@hobo/junctions";
import {
	defineStation,
	providerManagedConnectivity,
	registerProviderYard,
} from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	type ApplicationBundle,
} from "../../src/cd-application.js";
import {
	machineEnrollment,
	machineProjectionDigest,
} from "../../src/cd-machine-enrollment.js";
import { parseTopologyExports } from "../../src/cd-topology.js";
import { resolveYardBinding } from "../../src/cd-yard-release.js";

export function registeredMachine(
	root: string,
	tenant: string,
	now: () => number,
) {
	const file = join(root, "grants.json");
	const station = "team";
	const projections = new Map<string, string>();
	const lease = parseLease({
		campId: "edge/production",
		holderId: "agent:north-worker",
		reconcilerId: "north-worker",
		fence: "1",
		expiresAtMs: 6000,
	});
	if (!lease.ok) throw new Error("Invalid member");
	const { campId, reconcilerId, holderId } = lease.value;
	const configure = (name: string) =>
		registerProviderYard(
			yard(name, {
				provider: APPLICATION_PROVIDER,
				bindings: [
					{
						profile: "web/v1",
						productId: APPLICATION_PORT,
						connectivityId: providerManagedConnectivity(APPLICATION_PROVIDER),
					},
				],
				camps: [camp("production")],
			}),
			{
				mappings: {
					web: {
						build() {
							throw new Error("No builds");
						},
					},
				},
				providers() {
					throw new Error("No providers");
				},
			},
		);
	const target = configure("edge");
	const yards = [target, configure("origin")];
	const topology = parseTopologyExports(
		{
			station: defineStation(station, { yards, isolation: { tenant } }),
			junctions: [junction("east", { yards })],
			deliveries: [
				{
					mode: "prebuilt",
					productId: APPLICATION_PORT,
					yard: target,
					kinds: ["static"],
					projectionDigest: ({ freight }: { freight: string }) =>
						projections.get(freight),
					prepare() {
						throw new Error("No hosted deployment");
					},
				},
			],
		},
		{ stationId: station, tenant, source: "registered.mjs" },
	);
	if (!topology.ok) throw new Error(topology.message);
	const route = topology.routes?.get(campId);
	if (!route) throw new Error("Unregistered Camp");

	const grant = async (
		app: ApplicationBundle,
		freight: string,
		releaseId: string,
		memberKey: string,
	) => {
		const { spec } = app;
		const files = spec.files.map((path) => {
			const bytes = app.files.get(path);
			if (!bytes) throw new Error("missing file");
			return { path, size: bytes.length, digest: sha256Digest(bytes) };
		});
		projections.set(
			freight,
			machineProjectionDigest(releaseId, memberKey, reconcilerId, files),
		);
		const { pin } = await resolveYardBinding(
			{
				type: "yard",
				station,
				junction: route.junction,
				yard: target.name,
				productId: APPLICATION_PORT,
			},
			route,
			station,
			app,
			freight,
			tenant,
			campId,
			now(),
		);
		const enrollment = {
			targetId: releaseTargetId({
				app: spec.bindle,
				campId,
				provider: "yard",
				account: station,
				project: route.junction,
				resourceId: target.name,
				environment: "production",
			}),
			releaseId,
			memberKey,
			reconcilerId,
			spec,
			files,
			yardBinding: pin,
		};
		return {
			tenant,
			camp: campId,
			bindle: spec.bindle,
			allowed: [freight],
			delivery: { type: "machine", root },
			enrollment,
		};
	};
	const open = async () => {
		const member = await machineEnrollment(
			file,
			tenant,
			reconcilerId,
			[campId],
			topology.value,
			topology.routes,
		);
		if (!member) throw new Error("Missing registered member");

		return member;
	};
	return { file, open, grant, campId, reconcilerId, holderId };
}
