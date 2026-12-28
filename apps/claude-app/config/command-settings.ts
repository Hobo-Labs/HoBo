import type { StoredFields } from "../core/pins.js";
import {
	checkCommandSettings,
	type ParsedCommandSettings,
	parseCommandSettings,
} from "../src/_generated/cue/claude_app/parse.js";
import type { CommandSettings } from "../src/_generated/cue/claude_app/types.js";

export type SettingsStore = Readonly<{
	doc(path: string): Readonly<{
		get(): Promise<Readonly<{ exists: boolean; data(): StoredFields }>>;
		set(data: CommandSettings): Promise<void>;
	}>;
}>;

export type SettingsAccess = Readonly<{ db: SettingsStore; userId: string }>;

export const EMPTY_SETTINGS: ParsedCommandSettings = parseCommandSettings({
	project: "",
	camp: "",
});

export function settingsPath(userId: string): string {
	return `data/users/${userId}/commands`;
}

export async function readSettings(
	access: SettingsAccess,
): Promise<ParsedCommandSettings> {
	const snapshot = await access.db.doc(settingsPath(access.userId)).get();
	if (!snapshot.exists) return EMPTY_SETTINGS;
	const settings = checkCommandSettings(snapshot.data());
	return settings.ok ? settings.value : EMPTY_SETTINGS;
}

export async function writeSettings(
	access: SettingsAccess,
	settings: CommandSettings,
): Promise<ParsedCommandSettings> {
	const parsed = parseCommandSettings({
		project: settings.project.trim(),
		camp: settings.camp.trim(),
	});
	await access.db.doc(settingsPath(access.userId)).set({ ...parsed });
	return parsed;
}
