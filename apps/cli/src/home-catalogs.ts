import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type CatalogAuthority,
	openCatalogAuthority,
} from "@hobo/control-plane/catalogs";
import type { DurableEventStore } from "@hobo/core";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";

type Journal = Pick<DurableEventStore, "read">;

export function consoleDataDir(hoboHome: string): string {
	return join(hoboHome, "console");
}

function consoleJournal(hoboHome: string): Journal {
	const dataDir = consoleDataDir(hoboHome);
	return {
		async *read(stream, fromSeq) {
			if (!existsSync(defaultDbPath(dataDir))) return;
			const store = createRuntimeLocalEventStore({ dataDir });
			try {
				yield* store.read(stream, fromSeq);
			} finally {
				store.close();
			}
		},
	};
}

export function openHomeCatalogs(
	deployments: Journal,
	hoboHome: string | undefined,
): CatalogAuthority {
	if (hoboHome === undefined)
		return openCatalogAuthority({ store: deployments });
	const organizations = consoleJournal(hoboHome);
	return openCatalogAuthority({
		store: {
			read: (stream, fromSeq) =>
				(stream.startsWith("deployment:") ? deployments : organizations).read(
					stream,
					fromSeq,
				),
		},
	});
}
