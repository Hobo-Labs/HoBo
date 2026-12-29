import { postgres } from "@hobo/data-postgres";
import { bindle } from "@hobo-labs/sdk";

import { CD_CONTINUITY } from "../core/continuity.js";
import { CD_RESOURCES } from "../core/resources.js";

export { CD_RESOURCES, CD_TICK_SCHEDULE } from "../core/resources.js";

export const cdJournal = postgres.database({ version: ">=16" });

export default bindle("hobo-cd", (b) => {
	const journal = b.data().with(CD_CONTINUITY.journal);
	const config = b.secret().allow("access").with(CD_CONTINUITY.config);
	const api = b.api().dependsOn(journal, config);
	const tick = b.schedule().dependsOn(api);
	return {
		[CD_RESOURCES.api]: api,
		[CD_RESOURCES.tick]: tick,
		[CD_RESOURCES.journal]: journal,
		[CD_RESOURCES.config]: config,
	};
});
