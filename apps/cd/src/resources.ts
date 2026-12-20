export const CD_RESOURCES = Object.freeze({
	api: "cd-api",
	tick: "cd-tick",
	journal: "cd-journal",
	config: "cd-config",
} as const);

export const CD_TICK_SCHEDULE = Object.freeze({
	name: CD_RESOURCES.tick,
	cron: "*/5 * * * *",
} as const);
