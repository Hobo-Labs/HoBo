import { readFileSync } from "node:fs";
import { join } from "node:path";

export const approvedCompose = (
	projectDir: string,
	origin = "http://127.0.0.1:4312",
) =>
	JSON.parse(
		readFileSync(join(projectDir, "local.compose.json"), "utf8").replaceAll(
			"${HOBO_PUBLIC_ORIGIN}",
			origin,
		),
	);
