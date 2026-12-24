import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
	Inventory,
	isDatabaseImage,
	readBoundedText,
	reasons,
} from "./import-inventory.js";
import {
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "./json.js";

const settingTemplates = [".env.example", ".env.sample", ".env.template"];
const composeFiles = [
	"compose.yaml",
	"compose.yml",
	"docker-compose.yaml",
	"docker-compose.yml",
];
const composeExport =
	"Run docker compose --profile '*' config --no-interpolate --no-path-resolution --format json, save the result and inspect it with file=<path>.";
const literalPath = /^\/?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*\/?$/iu;

export interface CheckoutReview {
	readonly root: string;
	readonly kind: string;
	readonly image: string | undefined;
	readonly port: number | null;
	readonly portAssumed: boolean;
	readonly missing: readonly string[];
}

export function parseCheckoutReview(
	data: JsonValue | undefined,
	image: string | undefined,
): CheckoutReview | undefined {
	if (!isJsonObject(data) || !isJsonObject(data.settings)) return undefined;
	const { root, kind, port, framework } = data.settings;
	if (!isJsonString(root) || !isJsonString(kind)) return undefined;
	return {
		root,
		kind,
		image,
		port: port === null || port === undefined ? null : Number(port),
		portAssumed:
			["node", "python", "go"].includes(kind) &&
			!["next", "astro", "vite", "express"].some((web) => web === framework) &&
			isJsonObject(data.origin) &&
			data.origin.port === data.origin.build,
		missing: Array.isArray(data.missing)
			? data.missing.filter(isJsonString)
			: [],
	};
}

function volumePaths(dockerfile: string): string[] {
	return [...dockerfile.matchAll(/^[ \t]*VOLUME[ \t]+(.+)$/gimu)].flatMap(
		([, declared = ""]) => {
			const list = parseJsonValue(declared);
			return Array.isArray(list)
				? list.map((path) => (isJsonString(path) ? path : ""))
				: declared.trim().split(/\s+/u);
		},
	);
}

function listsOnlySettingNames(template: string): boolean {
	const lines = template
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
	return lines.every((line) =>
		/^(?:export\s+)?[A-Z_][A-Z0-9_]*\s*=/u.test(line),
	);
}

function declaredVercelSettings(manifest: string): string[] {
	const parsed = parseJsonValue(manifest);
	return isJsonObject(parsed)
		? Object.keys(parsed).filter(
				(name) =>
					!["crons", "version"].includes(name) && /^[a-z]{1,40}$/iu.test(name),
			)
		: [];
}

function cronPaths(manifest: string): string[] | undefined {
	const parsed = parseJsonValue(manifest);
	if (!isJsonObject(parsed)) return undefined;
	const crons = parsed.crons ?? [];
	if (!Array.isArray(crons)) return undefined;
	return crons.map((cron) =>
		isJsonObject(cron) && isJsonString(cron.path)
			? (cron.path.split(/[?#]/u)[0] ?? "")
			: "",
	);
}

export async function checkoutInventory(
	cwd: string,
	review: CheckoutReview,
): Promise<Inventory> {
	const inventory = new Inventory();
	const { root, kind, port } = review;
	const dockerfile = root === "." ? "Dockerfile" : `${root}/Dockerfile`;
	const roots = root === "." ? ["."] : [".", root];
	const unreadable = (file: string, instruction: string) =>
		inventory.record(
			`manifest/${file}`,
			"manifest",
			"unsupported",
			instruction,
		);
	const read = async (file: string) => {
		try {
			const text = await readBoundedText(join(cwd, file));
			if (text !== undefined) return text;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return undefined;
		}
		unreadable(
			file,
			"Replace this with a readable regular file under one megabyte, then inspect again.",
		);
		return undefined;
	};
	const image = kind === "docker" ? await read(dockerfile) : undefined;
	const base =
		review.image ??
		[
			...(image ?? "").matchAll(/^[ \t]*FROM[ \t]+(?:--\S+[ \t]+)*(\S+)/gimu),
		].at(-1)?.[1];
	const service = `service/${root === "." ? "app" : root}`;
	if (base && isDatabaseImage(base))
		inventory.record(service, "database", "move-separately", reasons.database);
	else if (
		port === null &&
		image !== undefined &&
		!/^[ \t]*EXPOSE\b/imu.test(image)
	)
		inventory.record(
			service,
			"worker",
			"unsupported",
			"No listening port is declared. If this app or its base image serves traffic, add port=<port> and inspect again. Otherwise recreate it as a worker.",
		);
	else if (review.missing.length > 0)
		inventory.record(service, "web", "unsupported", review.missing.join(" "));
	else
		inventory.record(
			service,
			"web",
			"recreate",
			review.portAssumed
				? `No port is declared, so port ${port} is assumed. If this app serves no traffic, recreate it as a worker. ${reasons.service}`
				: reasons.service,
		);
	if (kind === "image") return inventory;
	const recordPaths = (
		file: string,
		paths: readonly string[] | undefined,
		record: (path: string) => void,
	) => {
		if (!paths?.every((path) => literalPath.test(path)))
			unreadable(
				file,
				"Use a literal path for each volume or scheduled job in this file, then inspect again.",
			);
		for (const path of paths ?? [])
			if (literalPath.test(path)) record(path.replace(/^\/|\/$/gu, ""));
	};
	for (const directory of roots) {
		const at = (name: string) =>
			directory === "." ? name : `${directory}/${name}`;
		for (const template of settingTemplates.map(at)) {
			const text = await read(template);
			if (text === undefined) continue;
			if (!listsOnlySettingNames(text))
				unreadable(
					template,
					"Some lines in this file are not NAME= settings with an uppercase name, so they are not shown. Review the file privately and rewrite those lines, then inspect again.",
				);
			for (const name of Object.keys(parseEnv(text)))
				if (/^[A-Z_][A-Z0-9_]*$/u.test(name)) {
					inventory.record(
						`secret/${name}`,
						"secret-reference",
						"adopt",
						reasons.secret,
					);
					inventory.require(service, `secret/${name}`);
				}
		}
		for (const compose of composeFiles.map(at))
			if ((await read(compose)) !== undefined)
				unreadable(
					compose,
					`This file can declare more services, databases and volumes. ${composeExport}`,
				);
		for (const railway of ["railway.json", "railway.toml"].map(at))
			if ((await read(railway)) !== undefined)
				inventory.record(
					`platform-settings/${railway}`,
					"manifest",
					"unsupported",
					"Railway can read build, start, health check and cron settings from this file, which this review does not read. Recreate each one at the destination. The file does not list volumes, databases or settings, so also inspect an inventory of the project with source=railway.",
				);
		const vercel = await read(at("vercel.json"));
		if (vercel !== undefined) {
			const declared = declaredVercelSettings(vercel);
			if (declared.length > 0)
				inventory.record(
					`platform-settings/${at("vercel.json")}`,
					"manifest",
					"unsupported",
					`Vercel applies these settings from this file: ${declared.join(", ")}. Recreate each one at the destination before apply.`,
				);
			const schedules = new Map<string, number>();
			recordPaths(at("vercel.json"), cronPaths(vercel), (path) => {
				const count = (schedules.get(path) ?? 0) + 1;
				schedules.set(path, count);
				inventory.record(
					`scheduled-job/${path}`,
					"scheduled-job",
					"recreate",
					count > 1
						? `${count} schedules call this path. ${reasons.schedule}`
						: reasons.schedule,
				);
				inventory.require(`scheduled-job/${path}`, service);
			});
		}
	}
	if (image !== undefined)
		recordPaths(dockerfile, volumePaths(image), (path) => {
			inventory.record(
				`volume/${path}`,
				"volume",
				"move-separately",
				reasons.volume,
			);
			inventory.require(service, `volume/${path}`);
		});
	return inventory;
}

export async function composeGuidance(
	cwd: string,
): Promise<string | undefined> {
	const names = await readdir(cwd).catch((): string[] => []);
	const found = composeFiles.find((file) => names.includes(file));
	return found && `This checkout has ${found}. ${composeExport}`;
}
