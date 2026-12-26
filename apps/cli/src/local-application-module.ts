import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApplicationObservation } from "@hobo/management/operations";
import type { ApplicationObserver } from "@hobo/ui-control-api";
import { isJsonObject, isJsonString, parseJsonObject } from "./json.js";
import type { LocalInstallation } from "./local-installation.js";

export type LocalObserver = (input: {
	readonly scope: ApplicationObservation["scope"];
	readonly project: string;
	readonly confirmedByOwner: boolean;
	readonly dataPath?: string;
	readonly hoboHome: string;
}) => ApplicationObserver;

export type RetainedItem = Readonly<{
	item: string;
	custodian: string;
	deadline: string;
	charge: string;
	next: string;
}>;

export type LocalRetained = (input: {
	readonly hoboHome: string;
}) => Promise<readonly RetainedItem[]>;

export type LocalApplicationModule = {
	localObserver?: LocalObserver;
	localInstallation?: LocalInstallation;
	localRetained?: LocalRetained;
};

export async function applicationModule(projectDir: string, approved: boolean) {
	const manifest = join(projectDir, "package.json");
	if (!existsSync(manifest)) return undefined;
	const { exports } = parseJsonObject(await readFile(manifest, "utf8"));
	const target = isJsonObject(exports) ? exports["./application"] : undefined;
	if (target === undefined) return undefined;
	const entry = isJsonObject(target)
		? (target.import ?? target.default)
		: target;
	if (!isJsonString(entry)) {
		if (!approved) return undefined;
		throw new Error(
			"Export ./application as a path, or with an import or default path.",
		);
	}
	const module: LocalApplicationModule = await import(
		pathToFileURL(join(projectDir, entry)).href
	);
	return { entry, module };
}
