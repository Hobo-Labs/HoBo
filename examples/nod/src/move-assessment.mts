import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CueConstraintError } from "@hobo/core/cue";
import { stableDigest } from "@hobo/trails";
import { assessMove, type MoveResource } from "@hobo/trails/recovery";

import {
	type ParsedMoveFacts,
	parseMoveFacts,
} from "./_generated/cue/nod_move/parse.js";
import type { MoveBackup, MoveFacts } from "./_generated/cue/nod_move/types.js";
import { revision as supportedRevision } from "./images.ts";
import type { MoveFinding } from "./move-evidence.mts";

const installationInstructions = {
	"hobo-local":
		"The upstream backup cannot read an installation started with hobo up, because its keys stay in the owner store. Keep it running where it is.",
	desktop:
		"The desktop app keeps its data on that computer, and connecting it to a server does not move that data. Install a Linux server separately and keep the desktop data where it is.",
	other:
		"Only the Linux self-hosted layout can be moved. Keep this installation running and plan its move by hand.",
	unknown:
		"Find out whether the assistant runs from the desktop app or from a self-hosted Linux server, then assess again.",
};

const databaseInstructions = {
	external:
		"The upstream backup refuses a custom database address. Coordinate the provider's own backup with copies of the data volumes while Nod is stopped, and plan that move by hand.",
	unknown:
		"Check whether Nod uses the Postgres service of its own stack, then assess again. Do not copy the database address into the facts file.",
};

function eligibility(facts: MoveFacts) {
	const { source, destination, backup, route, limits } = facts;
	const blockers: MoveFinding[] = [];
	const block = (id: string, instruction: string) =>
		blockers.push({ id, instruction });

	if (source.owner !== "verified")
		block(
			"source-owner",
			"Ask the owner to sign in to the source and confirm the move. Copy nothing until they do.",
		);
	if (source.installation !== "self-hosted")
		block("source-installation", installationInstructions[source.installation]);
	if (source.database !== "bundled")
		block("source-database", databaseInstructions[source.database]);
	if (source.revision !== supportedRevision)
		block(
			"source-version",
			`Only revision ${supportedRevision} can be moved. Upgrade a separate copy to it first, or keep the source where it is.`,
		);
	if (source.id === destination.id)
		block("destination", "Choose a destination other than the source host.");
	if (!destination.freshInstallation)
		block(
			"destination-installation",
			"Choose a host without Nod settings, containers or volumes. The restore refuses existing ones.",
		);
	if (!destination.requirementsChecked)
		block(
			"destination-requirements",
			"Check the processor, memory and Docker version of the destination against the upstream self-hosting requirements.",
		);
	if (destination.bundleRevision !== source.revision)
		block(
			"destination-version",
			"Prepare the destination from the same revision as the source. A backup restores only on its own revision.",
		);
	if (!backup || backup.revision !== source.revision)
		block(
			"backup",
			"Back up the source on its current revision, then restore that backup on a separate host to prove it.",
		);
	if (!route?.domainVerified)
		block(
			"route",
			"Ask the owner to prove control of the address and record how it is routed now.",
		);
	if (!limits.approvedDowntimeMs)
		block("downtime-limit", "Ask the owner to approve a downtime limit.");
	else if (limits.maintenanceWindowMs < limits.approvedDowntimeMs)
		block(
			"maintenance-window",
			"Reserve a maintenance window at least as long as the approved downtime.",
		);
	if (
		route &&
		limits.approvedDowntimeMs &&
		route.dnsTtlMs >= limits.approvedDowntimeMs
	)
		block(
			"route-ttl",
			"Lower the DNS time to live below the approved downtime, and wait for the old value to expire before the move.",
		);
	const storage = storageBlocker(facts);
	if (storage && source.installation === "self-hosted") blockers.push(storage);
	return blockers;
}

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

const total = (sizes: readonly number[]) =>
	sizes.reduce((sum, bytes) => sum + bytes, 0);

function storageBlocker({
	source,
	destination,
	backup,
}: MoveFacts): MoveFinding | undefined {
	const volumes = Object.values(source.volumeBytes).filter(
		(bytes) => bytes !== null,
	);
	if (
		destination.availableBytes === null ||
		volumes.length < Object.keys(source.volumeBytes).length
	)
		return {
			id: "destination-storage",
			instruction:
				"Measure every source volume and the free space on the destination.",
		};
	if (!backup) return undefined;
	const required = total(volumes) + 2 * total(Object.values(backup.fileBytes));
	return destination.availableBytes < required
		? {
				id: "destination-storage",
				instruction: `Free at least ${required} bytes on the destination for the encrypted archive, the unpacked backup and the restored volumes.`,
			}
		: undefined;
}

function resources({ fileBytes }: MoveBackup): MoveResource[] {
	return [
		{ id: "server", kind: "web", bytes: null, supported: true },
		{ id: "browser", kind: "worker", bytes: null, supported: true },
		{ id: "workspace", kind: "worker", bytes: null, supported: true },
		...Object.entries(fileBytes).map(([id, bytes]) => ({
			id,
			kind: id === "postgres.dump" ? ("database" as const) : ("files" as const),
			bytes,
			supported: true,
		})),
	];
}

function planMove(facts: MoveFacts) {
	const { source, destination, backup, route, limits } = facts;
	if (
		!backup ||
		!route ||
		!source.revision ||
		!limits.approvedDowntimeMs ||
		destination.availableBytes === null
	)
		return null;
	const moved = resources(backup);
	return assessMove({
		source: source.id,
		target: destination.id,
		applicationDigest: sha256(source.revision),
		routeDigest: route.digest.slice("sha256:".length),
		snapshotDigest: backup.digest.slice("sha256:".length),
		sourceSchema: source.revision,
		supportedSchemas: [supportedRevision],
		resources: moved,
		capacityBytes: destination.availableBytes,
		availableSlots: moved.length,
		egressMicrosPerGB: limits.egressMicrosPerGB,
		overlapMicrosPerHour:
			source.microsPerHour === null || destination.microsPerHour === null
				? null
				: source.microsPerHour + destination.microsPerHour,
		overlapMs: limits.overlapMs,
		dnsTtlMs: route.dnsTtlMs,
		freezeLimitMs: limits.approvedDowntimeMs,
		budgetMicros: limits.budgetMicros,
		validatedBackup: backup.restoreVerified,
	});
}

export function assessNodMove(facts: ParsedMoveFacts) {
	const refusals = eligibility(facts);
	const plan = refusals.length ? null : planMove(facts);
	const blockers =
		plan?.blockers.map((instruction) => ({ id: "plan", instruction })) ??
		refusals;
	return {
		ready: plan !== null && blockers.length === 0,
		blockers,
		plan: plan && {
			digest: stableDigest({
				facts: JSON.parse(JSON.stringify(facts)),
				plan: plan.digest,
			}),
			transferBytes: plan.transferBytes,
			cost: plan.cost,
			actions: plan.actions,
		},
		source: "unchanged",
	};
}

async function loadFacts(path: string) {
	try {
		return parseMoveFacts(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		console.error(
			error instanceof CueConstraintError
				? error.message
				: "Could not read the facts file as JSON.",
		);
		return undefined;
	}
}

if (import.meta.main) {
	const [path, ...rest] = process.argv.slice(2);
	if (!path || rest.length)
		console.error("Provide one JSON file with the facts of the move.");
	const facts = path && !rest.length ? await loadFacts(path) : undefined;
	if (facts) {
		const assessment = assessNodMove(facts);
		console.log(JSON.stringify(assessment, null, "\t"));
		process.exitCode = assessment.ready ? 0 : 1;
	} else process.exitCode = 2;
}
