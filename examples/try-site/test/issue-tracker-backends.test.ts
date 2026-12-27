import { repoPath } from "@hobo/repo-root";
import { beforeAll, describe, expect, it } from "vitest";
import { type CatalogApp, loadAppCatalog } from "../app-catalog.js";
import {
	BackendRefused,
	chooseBackend,
} from "../issue-tracker/choose-backend.js";
import { stackConfig } from "../issue-tracker/supabase-stack.js";

describe("issue tracker backends", () => {
	let app: CatalogApp;

	beforeAll(async () => {
		const { apps } = await loadAppCatalog(repoPath("."));
		const listed = apps.find(({ id }) => id === "issue-tracker");
		if (!listed) throw new Error("The issue tracker has no listing.");
		app = listed;
	});

	it("starts only the backend that has run every feature", () => {
		const startable = (app.backends ?? []).filter(({ id }) => {
			try {
				return chooseBackend(app, id);
			} catch (error) {
				if (error instanceof BackendRefused) return false;
				throw error;
			}
		});
		expect(startable.map(({ id }) => id)).toEqual(["supabase"]);
	});

	it.each(["neon", "convex"])(
		"refuses %s and gives every missing feature’s next step",
		(id) => {
			const backend = app.backends?.find((candidate) => candidate.id === id);
			if (!backend) throw new Error(`${id} isn’t listed.`);
			const { sql, authentication, files, realtime } = backend;
			expect.assertions(5);
			try {
				chooseBackend(app, id);
			} catch (error) {
				const message = String(error);
				expect(message).toContain("Nothing was started.");
				for (const feature of [sql, authentication, files, realtime])
					expect(message).toContain("next" in feature && feature.next);
			}
		},
	);

	it("refuses a backend when a single feature is missing", () => {
		const [supabase] = app.backends ?? [];
		const [, neon] = app.backends ?? [];
		if (!supabase || !neon) throw new Error("Two backends must be listed.");
		expect(() =>
			chooseBackend(
				{ ...app, backends: [{ ...supabase, files: neon.files }] },
				"supabase",
			),
		).toThrow(/Nothing was started\.\n- Files: unsupported\. Next step: .+$/u);
	});

	it("names the choices for an unknown backend", () => {
		expect(() => chooseBackend(app, "firebase")).toThrow(
			"Choose one of: supabase, neon, convex.",
		);
	});

	it("starts only the services the tracker uses, on its own ports", () => {
		expect(stackConfig({ project: "example", port: 6000 })).toMatchObject({
			project_id: "example",
			api: { port: 6000 },
			db: { port: 6001, shadow_port: 6002 },
			studio: { enabled: false },
			local_smtp: { enabled: false },
			edge_runtime: { enabled: false },
			analytics: { enabled: false },
			auth: { enable_anonymous_sign_ins: false },
		});
	});
});
