import { repoPath } from "@hobo/repo-root";

import { writeAgentDocs } from "../src/agent-docs/gate.js";

const written = await writeAgentDocs(
	repoPath(import.meta.url, "docs/agent-docs"),
);
for (const path of written) {
	console.log(`wrote ${path}`);
}
