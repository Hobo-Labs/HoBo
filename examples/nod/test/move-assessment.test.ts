import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveInside } from "@hobo/core/contained-path";
import { expect, it } from "vitest";
import { parseMoveFacts } from "../src/_generated/cue/nod_move/parse.ts";
import type { MoveFacts } from "../src/_generated/cue/nod_move/types.ts";
import { revision } from "../src/images.ts";
import { assessNodMove } from "../src/move-assessment.mts";

const digest = `sha256:${"a".repeat(64)}`;
const backup = {
	revision,
	digest,
	fileBytes: {
		"postgres.dump": 200,
		"server-data.tar.gz": 150,
		"workspace-data.tar.gz": 100,
		"workspace-tools.tar.gz": 50,
		"browser-data.tar.gz": 0,
	},
	restoreVerified: true,
};
const route = { digest, domainVerified: true, dnsTtlMs: 60_000 };
const facts: MoveFacts = {
	source: {
		id: "old-host",
		owner: "verified",
		installation: "self-hosted",
		database: "bundled",
		revision,
		microsPerHour: 7_000,
		volumeBytes: {
			"postgres-data": 400,
			"server-data": 300,
			"workspace-data": 200,
			"workspace-tools": 100,
			"browser-data": 0,
		},
	},
	destination: {
		id: "new-host",
		microsPerHour: 9_000,
		freshInstallation: true,
		requirementsChecked: true,
		bundleRevision: revision,
		availableBytes: 50_000_000_000,
	},
	backup,
	route,
	limits: {
		approvedDowntimeMs: 1_800_000,
		maintenanceWindowMs: 3_600_000,
		overlapMs: 86_400_000,
		budgetMicros: 1_000_000,
		egressMicrosPerGB: 1_000_000,
	},
};

const assess = (input: MoveFacts) => assessNodMove(parseMoveFacts(input));
const blockerIds = (input: MoveFacts) =>
	assess(input).blockers.map(({ id }) => id);

it("prices the overlap on both hosts and binds an approval to the exact move", () => {
	const assessment = assess(facts);
	expect(assessment).toMatchObject({
		ready: true,
		blockers: [],
		source: "unchanged",
		plan: {
			transferBytes: 500,
			cost: { egress: 1, overlap: 384_000, total: 384_001 },
		},
	});
	for (const changed of [
		{ ...facts, destination: { ...facts.destination, id: "another-host" } },
		{ ...facts, limits: { ...facts.limits, maintenanceWindowMs: 7_200_000 } },
		{
			...facts,
			source: { ...facts.source, microsPerHour: 9_000 },
			destination: { ...facts.destination, microsPerHour: 7_000 },
		},
	])
		expect(assess(changed).plan?.digest).not.toBe(assessment.plan?.digest);
});

it.each<[string, Partial<MoveFacts["source"]>, RegExp]>([
	["source-owner", { owner: "unverified" }, /owner to sign in/u],
	["source-installation", { installation: "desktop" }, /desktop app keeps/u],
	["source-installation", { installation: "hobo-local" }, /owner store/u],
	["source-installation", { installation: "unknown" }, /Find out whether/u],
	["source-database", { database: "external" }, /provider's own backup/u],
	["source-database", { database: "unknown" }, /Do not copy the database/u],
])("refuses %s given %j and says what to do", (id, source, instruction) => {
	const assessment = assess({
		...facts,
		source: { ...facts.source, ...source },
	});
	expect(assessment).toMatchObject({ ready: false, plan: null });
	expect(assessment.blockers).toEqual([
		{ id, instruction: expect.stringMatching(instruction) },
	]);
});

it("refuses an unsupported release even when every copy agrees on it", () => {
	const old = "b".repeat(40);
	expect(
		blockerIds({
			...facts,
			source: { ...facts.source, revision: old },
			destination: { ...facts.destination, bundleRevision: old },
			backup: { ...backup, revision: old },
		}),
	).toEqual(["source-version"]);
});

it("lists everything the owner has to settle in one assessment", () => {
	expect(
		blockerIds({
			source: { ...facts.source, owner: "unverified", revision: null },
			destination: {
				...facts.destination,
				id: facts.source.id,
				freshInstallation: false,
				requirementsChecked: false,
			},
			backup: null,
			route: null,
			limits: { ...facts.limits, approvedDowntimeMs: null },
		}),
	).toEqual([
		"source-owner",
		"source-version",
		"destination",
		"destination-installation",
		"destination-requirements",
		"destination-version",
		"backup",
		"route",
		"downtime-limit",
	]);
	expect(
		blockerIds({
			...facts,
			limits: { ...facts.limits, maintenanceWindowMs: 1_000 },
		}),
	).toEqual(["maintenance-window"]);
	expect(
		blockerIds({ ...facts, route: { ...route, dnsTtlMs: 1_800_000 } }),
	).toEqual(["route-ttl"]);
});

it("holds an eligible move until its price and backup are proven", () => {
	const assessment = assess({
		...facts,
		source: { ...facts.source, microsPerHour: null },
		backup: { ...backup, restoreVerified: false },
	});
	expect(assessment).toMatchObject({
		ready: false,
		plan: { cost: { total: null } },
	});
	expect(assessment.blockers).toEqual([
		{ id: "plan", instruction: "Prove a backup restore before copying." },
		{ id: "plan", instruction: "Verify the rates and spending limit." },
	]);
});

it("needs room for the archive, the unpacked backup and the volumes", () => {
	const withRoom = (availableBytes: number | null) =>
		blockerIds({
			...facts,
			destination: { ...facts.destination, availableBytes },
		});
	expect(withRoom(2_000)).toEqual([]);
	expect(withRoom(1_999)).toEqual(["destination-storage"]);
	expect(withRoom(null)).toEqual(["destination-storage"]);
	expect(
		blockerIds({
			...facts,
			source: {
				...facts.source,
				volumeBytes: { ...facts.source.volumeBytes, "server-data": null },
			},
		}),
	).toEqual(["destination-storage"]);
});

it("refuses facts that carry anything beyond the reviewed fields", () => {
	expect(() =>
		parseMoveFacts({
			...facts,
			source: { ...facts.source, databaseUrl: "postgres://private" },
		}),
	).toThrow(/additional propert/u);
});

async function inventory(directory: string) {
	const names = (await readdir(directory)).sort();
	return Promise.all(
		names.map(async (name) => {
			const content = await readFile(resolveInside(directory, name));
			return `${name} ${createHash("sha256").update(content).digest("hex")}`;
		}),
	);
}

it("assesses beside the source without permission to write or start anything", async () => {
	const source = await mkdtemp(join(tmpdir(), "nod-move-"));
	try {
		await writeFile(join(source, "postgres.dump"), "synthetic history");
		await writeFile(join(source, "facts.json"), JSON.stringify(facts));
		const before = await inventory(source);
		const { stdout } = await promisify(execFile)(
			process.execPath,
			[
				"--permission",
				"--allow-fs-read=*",
				"--allow-addons",
				"--import",
				fileURLToPath(
					new URL("../../../scripts/lib/ts-loader.mts", import.meta.url),
				),
				fileURLToPath(new URL("../src/move-assessment.mts", import.meta.url)),
				join(source, "facts.json"),
			],
			{ cwd: source },
		);
		expect(JSON.parse(stdout)).toMatchObject({
			ready: true,
			source: "unchanged",
		});
		expect(await inventory(source)).toEqual(before);
	} finally {
		await rm(source, { recursive: true });
	}
});
