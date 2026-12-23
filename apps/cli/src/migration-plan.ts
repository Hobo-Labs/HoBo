import type { Inventory, InventoryEntry } from "./import-inventory.js";

export const migrationSteps = {
	railway: [
		"Confirm who owns the Railway project and the DNS records of each custom domain. Compare this review with railway volume list --json and railway domain list.",
		"Set each listed setting again at the destination. Railway never shows a sealed value, so get a new one from the service that issued it.",
		"Stop writes, then copy the data. Download each volume with railway volume files, and export each database with its own tools through railway connect <database> --tunnel-only. A Railway volume backup restores only inside the same project and environment.",
		"Restore every copy somewhere separate and verify it.",
		"Recreate the services in dependency order. Mount each volume at the same path as before, and compare the order with the Railway reference variables of each service. Run health checks.",
		"Measure downtime in a rehearsal, then change the DNS records. Keep the Railway project running until the destination passes its health checks.",
	],
	vercel: [
		"Confirm who owns the Vercel project and where DNS is hosted, using vercel domains inspect <domain>. If Vercel hosts the DNS, copy every record from vercel dns list <domain>, mail records included.",
		"Set each listed setting again at the destination. Vercel cannot return a Secret variable, so get a new value from the service that issued it.",
		"Find the owner of each external database with vercel integration list. Keep that provider, or stop writes and export the data with its own tools. Copy Vercel Blob files separately.",
		"Restore every copy somewhere separate and verify it.",
		"Recreate the app in dependency order. Replace functions, Routing Middleware, incremental static regeneration, image optimization and cron jobs by hand. Run health checks.",
		"Measure downtime in a rehearsal, then change the DNS records. Keep the Vercel deployment running until the destination passes its health checks.",
	],
	compose: [
		"Confirm who runs the Docker host and who owns the DNS records.",
		"Set each listed secret and variable again at the destination.",
		"Stop writes, then export each database with its own tools and copy each named volume. A volume with only the files of a database you exported needs no second copy. Copy host folders separately.",
		"Restore every copy somewhere separate and verify it.",
		"Recreate the services in dependency order. Check build arguments without a value by hand, because Compose leaves them out of the export. Run health checks.",
		"Measure downtime in a rehearsal, then change the route. Keep the Compose project running until the destination passes its health checks.",
	],
	coolify: [
		"Confirm who runs the Coolify server and who owns the DNS records. Compose cannot export is_directory, content or exclude_from_hc, so remove them from a copy of the file and list the folders they create.",
		"Move each value that Coolify generated, such as SERVICE_PASSWORD_ and SERVICE_USER_ variables, privately from Coolify to the destination. Do not generate new values for existing data.",
		"Stop writes, then export each database with its own tools and copy each volume. A volume with only the files of a database you exported needs no second copy. Coolify adds its resource ID to volume names, so check the real names on the server. Copy folders under /data/coolify separately.",
		"Restore every copy somewhere separate and verify it.",
		"Recreate the services in dependency order. Replace the coolify network, the proxy labels and the SERVICE_URL_ and SERVICE_FQDN_ addresses with destination routes. Run health checks.",
		"Measure downtime in a rehearsal, then change the DNS records. Keep the Coolify resource running until the destination passes its health checks.",
	],
	dokploy: [
		"Confirm who runs the Dokploy server and who owns the DNS records. Check the Domains tab, because Dokploy can add routes that are not in the Compose file.",
		"Set each listed secret and variable again at the destination, including project and environment variables from Dokploy.",
		"Stop writes, then export each database with its own tools and copy each named volume. A volume with only the files of a database you exported needs no second copy. Dokploy volume backups leave out ../files folders, so copy those separately.",
		"Restore every copy somewhere separate and verify it.",
		"Recreate the services in dependency order. Replace dokploy-network and the Traefik labels with destination routes. Run health checks.",
		"Measure downtime in a rehearsal, then change the DNS records. Keep the Dokploy service running until the destination passes its health checks.",
	],
	checkout: [
		"Confirm who runs the current app and who owns the DNS records. A checkout does not show where the app runs.",
		"Check the detected build settings, then set each listed setting again at the destination.",
		"Stop writes, then copy the data in each declared volume. List any database the app connects to, because a checkout does not show it.",
		"Restore every copy somewhere separate and verify it.",
		"Build and start the app at the destination, then recreate its schedules. Run health checks.",
		"Measure downtime in a rehearsal, then change the route. Keep the current app running until the destination passes its health checks.",
	],
} as const;

export type MigrationSource = keyof typeof migrationSteps;

const movingOrder: readonly InventoryEntry["kind"][] = [
	"secret-reference",
	"config",
	"network",
	"volume",
	"database",
	"service-reference",
	"web",
	"worker",
	"scheduled-job",
	"hostname",
];

export interface OrderedResource {
	readonly id: string;
	readonly after: string[];
}

export type DependencyOrder =
	| { readonly order: OrderedResource[] }
	| { readonly cycle: string[] };

export function dependencyOrder(inventory: Inventory): DependencyOrder {
	const resources = inventory
		.entries()
		.filter(({ kind }) => movingOrder.includes(kind))
		.sort(
			(a, b) =>
				movingOrder.indexOf(a.kind) - movingOrder.indexOf(b.kind) ||
				a.id.localeCompare(b.id),
		);
	const known = new Set(resources.map(({ id }) => id));
	const visit = (id: string) => ({
		id,
		next: 0,
		after: inventory
			.requirements(id)
			.filter((required) => known.has(required))
			.sort((a, b) => a.localeCompare(b)),
	});
	const placed = new Set<string>();
	const order: OrderedResource[] = [];
	for (const { id: start } of resources) {
		if (placed.has(start)) continue;
		const path = [visit(start)];
		const active = new Set([start]);
		for (let step = path.at(-1); step; step = path.at(-1)) {
			const required = step.after[step.next++];
			if (required === undefined) {
				path.pop();
				active.delete(step.id);
				placed.add(step.id);
				order.push({ id: step.id, after: step.after });
			} else if (active.has(required)) {
				const ids = path.map(({ id }) => id);
				return { cycle: [...ids.slice(ids.indexOf(required)), required] };
			} else if (!placed.has(required)) {
				path.push(visit(required));
				active.add(required);
			}
		}
	}
	return { order };
}

function reaches(
	inventory: Inventory,
	from: string,
	targets: ReadonlySet<string>,
): boolean {
	const seen = new Set([from]);
	for (const id of seen)
		for (const required of inventory.requirements(id)) {
			if (targets.has(required)) return true;
			seen.add(required);
		}
	return false;
}

export function downtimeAssumptions(inventory: Inventory): string[] {
	const entries = inventory.entries().sort((a, b) => a.id.localeCompare(b.id));
	const has = (...kinds: InventoryEntry["kind"][]) =>
		entries.some(({ kind }) => kinds.includes(kind));
	const runsCode = has("web", "worker", "scheduled-job");
	const stored = entries
		.filter(({ kind }) => kind === "database" || kind === "volume")
		.map(({ id }) => id);
	const paused = entries
		.filter(
			({ id, kind }) =>
				["web", "worker", "scheduled-job"].includes(kind) &&
				reaches(inventory, id, new Set(stored)),
		)
		.map(({ id }) => id);
	return [
		"No duration is estimated. Measure each pause in a rehearsal.",
		...(runsCode
			? [
					"A service that does not use the data being moved can start at the destination while the source still serves traffic, so it should pause only for the route change.",
				]
			: []),
		...(stored.length > 0
			? [
					`Writes stop from the final copy until the restored copy passes its checks. The pause grows with data size. Affected: ${stored.join(", ")}.`,
				]
			: []),
		...(paused.length > 0
			? [
					`These depend on that data, so expect them to be down for the whole pause unless the app has a read-only mode: ${paused.join(", ")}.`,
				]
			: []),
		...(stored.length > 0
			? [
					"A service can also reach data through its settings or a read-only path. This review does not link those, so check them by hand.",
				]
			: []),
		...(runsCode
			? [
					"A service that runs jobs or schedules stops at the source before its replacement starts, so no job runs twice. Work waits or is missed during that gap.",
				]
			: []),
		...(has("hostname")
			? [
					"After a DNS change, some visitors reach the source until the old record expires. Keep the source running for at least that long.",
				]
			: []),
	];
}
