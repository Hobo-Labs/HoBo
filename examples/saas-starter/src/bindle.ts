import { bindle } from "@hobo/bindles";
import { honoEntrypoint } from "@hobo/bindles-hono";

import { app as saasApi } from "./api.js";
import { app as saasWeb } from "./webapp.js";

export default bindle("saas-starter", (b) => {
	const records = b.kv().allow("get", "set");
	const api = b.api(honoEntrypoint(saasApi)).dependsOn(records);
	const web = b.web(honoEntrypoint(saasWeb)).dependsOn(api);
	return { records, api, web };
});
