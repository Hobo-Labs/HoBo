import { posix } from "node:path";
import { z } from "zod";
import { parseJsonValue } from "./json.js";
import type { dockerCommand } from "./local-container-engine.js";
import type { LocalContainerPlan } from "./local-container-plan.js";

const imageFormat = '{"id":{{json .Id}},"config":{{json .Config}}}';
const pgdata =
	'{{range .Config.Env}}{{if eq (index (split . "=") 0) "PGDATA"}}{{.}}{{end}}{{end}}';
const containerFormat = `{"image":{{json .Image}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"mounts":{{json .Mounts}},"tmpfs":{{json .HostConfig.Tmpfs}},"pgdata":"${pgdata}"}`;

const databasePath = z.string().transform((entry) => {
	const value = entry.replace(/^PGDATA=/u, "");
	return value ? posix.resolve(value) : undefined;
});
const imageStorage = z.object({
	id: z.string(),
	config: z
		.object({
			Volumes: z.record(z.string(), z.object({})).nullish(),
			Env: z.array(z.string()).nullish(),
		})
		.transform(({ Volumes, Env }) => ({
			volumes: Object.keys(Volumes ?? {}).map((path) => posix.resolve(path)),
			pgdata: databasePath.parse(
				Env?.find((entry) => entry.startsWith("PGDATA=")) ?? "",
			),
		})),
});
const containerStorage = z.object({
	image: z.string(),
	service: z.string(),
	mounts: z.array(
		z.object({
			Type: z.string(),
			Name: z.string().optional(),
			Destination: z.string(),
		}),
	),
	tmpfs: z.record(z.string(), z.string()).nullish(),
	pgdata: databasePath,
});

type Run = typeof dockerCommand;
type Storage = {
	readonly saved: readonly string[];
	readonly memory: readonly string[];
	readonly unnamed: readonly string[];
	readonly database: string | undefined;
	readonly imageDatabase: string | undefined;
};
export type UnsavedData = { readonly path: string; readonly mount: string };

function contains(parent: string, path: string) {
	return path === parent || path.startsWith(`${parent.replace(/\/$/u, "")}/`);
}

export function unsavedData({
	saved,
	memory,
	unnamed,
	database,
	imageDatabase,
}: Storage): UnsavedData[] {
	if (!saved.length) return [];
	const holderOf = (path: string) =>
		[...saved, ...memory, ...unnamed]
			.filter((parent) => contains(parent, path))
			.sort((a, b) => b.length - a.length)[0];
	const held = (path: string | undefined) =>
		path !== undefined && (saved.includes(path) || memory.includes(path));
	const found = new Map<string, UnsavedData>();
	if (database) {
		const holder = holderOf(database);
		const mount = holder ?? database;
		const chosen = database !== imageDatabase;
		const related = saved.some(
			(path) => contains(path, mount) || contains(mount, path),
		);
		if (!held(holder) && (chosen || related))
			found.set(mount, { path: database, mount });
	}
	for (const path of unnamed) {
		const unused = path === imageDatabase && database !== imageDatabase;
		if (
			!unused &&
			!found.has(path) &&
			saved.some((parent) => contains(parent, path))
		)
			found.set(path, { path, mount: path });
	}
	return [...found.values()];
}

function rows<T>(output: string, schema: z.ZodType<T>) {
	return output
		.split("\n")
		.filter(Boolean)
		.map((row) => schema.parse(parseJsonValue(row)));
}

async function inspectImages(ids: readonly string[], run: Run) {
	const unique = [...new Set(ids)];
	if (!unique.length)
		return new Map<string, z.infer<typeof imageStorage>["config"]>();
	const images = rows(
		await run(["image", "inspect", "--format", imageFormat, ...unique]),
		imageStorage,
	);
	return new Map(images.map(({ id, config }) => [id, config]));
}

export async function plannedUnsavedData(
	{ approval, plan }: Pick<LocalContainerPlan, "approval" | "plan">,
	run: Run,
) {
	const images = await inspectImages(
		Object.values(approval.images).flatMap((id) => id ?? []),
		run,
	);
	return Object.entries(plan.services).flatMap(([service, spec]) => {
		const image = images.get(approval.images[service] ?? "");
		if (!image)
			throw new Error("The storage of an approved image could not be read");
		const saved = (spec.volumes ?? []).flatMap(({ type, target }) =>
			type === "volume" ? [posix.resolve(target)] : [],
		);
		const memory = (spec.tmpfs ?? []).map((entry) =>
			posix.resolve(entry.split(":", 1)[0] ?? entry),
		);
		const chosen = spec.environment?.PGDATA;
		return unsavedData({
			saved,
			memory,
			unnamed: image.volumes.filter(
				(path) => !saved.includes(path) && !memory.includes(path),
			),
			database: chosen ? posix.resolve(chosen) : image.pgdata,
			imageDatabase: image.pgdata,
		}).map((data) => ({ service, ...data }));
	});
}

export async function existingUnsavedData(ids: readonly string[], run: Run) {
	if (!ids.length) return [];
	const containers = rows(
		await run([
			"inspect",
			"--type",
			"container",
			"--format",
			containerFormat,
			...ids,
		]),
		containerStorage,
	);
	const images = new Map(
		(
			await Promise.all(
				[...new Set(containers.map(({ image }) => image))].map((id) =>
					inspectImages([id], run).catch(() => new Map()),
				),
			)
		).flatMap((found) => [...found]),
	);
	return containers.flatMap(
		({ service, image, mounts, tmpfs, pgdata: database }) => {
			const volumes = mounts.filter(({ Type }) => Type === "volume");
			const targets = (unnamed: boolean) =>
				volumes
					.filter(({ Name }) => /^[a-f0-9]{64}$/u.test(Name ?? "") === unnamed)
					.map(({ Destination }) => posix.resolve(Destination));
			return unsavedData({
				saved: targets(false),
				memory: Object.keys(tmpfs ?? {}).map((path) => posix.resolve(path)),
				unnamed: targets(true),
				database,
				imageDatabase: images.get(image)?.pgdata,
			}).map((data) => ({ service, ...data }));
		},
	);
}
