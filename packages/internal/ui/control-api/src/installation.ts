import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, type JsonValue } from "@hobo/core/json";
import { parseApplicationInstallation } from "./_generated/cue/control_api/parse.js";
import type { ApplicationInstallation } from "./_generated/cue/control_api/types.js";

export type { ApplicationInstallation };

export interface ApplicationInstaller {
	progress(): Promise<ApplicationInstallation>;
	install(): Promise<ApplicationInstallation>;
}

async function readInstallation(installer: ApplicationInstaller) {
	return parseApplicationInstallation(await installer.progress());
}

export async function currentInstallation(
	installer: ApplicationInstaller,
	timeoutMs = 10_000,
): Promise<ApplicationInstallation | undefined> {
	return Promise.race([
		readInstallation(installer),
		delay(timeoutMs, undefined, { ref: false }),
	]).catch(() => undefined);
}

export async function installationCommand(
	installer: ApplicationInstaller,
	body: JsonValue,
) {
	if (!isJsonObject(body) || Object.keys(body).length !== 1) return undefined;
	switch (body.intent) {
		case "progress":
			return readInstallation(installer);
		case "install":
			return parseApplicationInstallation(await installer.install());
		default:
			return undefined;
	}
}
