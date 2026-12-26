import type { CatalogApp } from "../app-catalog.js";

export class BackendRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BackendRefused";
	}
}

export function chooseBackend(app: CatalogApp, id: string) {
	const backends = app.backends ?? [];
	const backend = backends.find((candidate) => candidate.id === id);
	if (!backend)
		throw new BackendRefused(
			`${app.title} has no backend named ${id}. Choose one of: ${backends.map((candidate) => candidate.id).join(", ")}.`,
		);
	const { sql, authentication, files, realtime } = backend;
	const missing = [
		{ name: "SQL", feature: sql },
		{ name: "Sign-in", feature: authentication },
		{ name: "Files", feature: files },
		{ name: "Realtime", feature: realtime },
	].flatMap(({ name, feature }) =>
		"next" in feature
			? [`- ${name}: ${feature.status}. Next step: ${feature.next}`]
			: [],
	);
	if (missing.length > 0)
		throw new BackendRefused(
			[
				`${app.title} can’t run on ${backend.name} yet. Nothing was started.`,
				...missing,
			].join("\n"),
		);
	return backend;
}
