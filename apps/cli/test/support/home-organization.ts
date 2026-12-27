import { openCatalogs } from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { onTestFinished } from "vitest";
import { consoleDataDir } from "../../src/home-catalogs.js";
import { catalogDecisionId } from "../../src/provider-ids.js";

export async function homeOrganization(
	home: string,
	tenant: string,
	project: string,
	registry: Parameters<typeof openCatalogs>[0]["registry"],
) {
	const store = createRuntimeLocalEventStore({ dataDir: consoleDataDir(home) });
	onTestFinished(() => store.close());
	const member = { tenant, principal: "idp.example/ada" };
	const organizations = openOrganizations({
		store,
		member,
		newId: () => "acme-1",
		mayAssignProject: async () => true,
	});
	const { id } = await organizations.create("Acme");
	const { workspaces } = await organizations.createWorkspace(id, "Web");
	await organizations.assignProject(id, workspaces[0]?.id ?? "", project);
	return {
		id,
		catalogs: openCatalogs({
			store,
			member,
			registry,
			decisionId: catalogDecisionId,
		}),
	};
}
