import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	type CatalogAuthority,
	openCatalogAuthority,
} from "@hobo/control-plane/catalogs";
import type { DurableEventStore } from "@hobo/core";
import { collectUnique } from "@hobo/core/collect-unique";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";
import { catalogDecisionId } from "./provider-ids.js";

type Journal = Pick<DurableEventStore, "read">;

export function consoleDataDir(hoboHome: string): string {
	return join(hoboHome, "console");
}

function consoleJournal(hoboHome: string): Journal {
	const dataDir = consoleDataDir(hoboHome);
	return {
		async *read(stream, fromSeq) {
			try {
				await stat(defaultDbPath(dataDir));
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT"
				)
					return;
				throw error;
			}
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
		return openCatalogAuthority({
			store: deployments,
			decisionId: catalogDecisionId,
		});
	const organizations = consoleJournal(hoboHome);
	return openCatalogAuthority({
		decisionId: catalogDecisionId,
		store: {
			read: (stream, fromSeq) =>
				(stream.startsWith("deployment:") ? deployments : organizations).read(
					stream,
					fromSeq,
				),
		},
	});
}

export function relayCatalogs(
	catalogs: CatalogAuthority,
	yards: readonly { name: string; providerId: string }[],
): Pick<CatalogAuthority, "planning"> {
	const named = collectUnique(
		yards,
		({ name }) => `yard:${name}`,
		(first, second) => first.providerId === second.providerId,
	);
	if (named.kind === "conflict")
		throw new Error("Two Yards with one name use different providers.");
	const actual = (id: string) => named.entries.get(id)?.providerId ?? id;
	return {
		async planning(registry, scope) {
			const running =
				scope.running &&
				new Map(
					[...scope.running].map(([resource, supplied]) => [
						resource,
						supplied.organization === undefined
							? { id: actual(supplied.id) }
							: supplied,
					]),
				);
			const governed = await catalogs.planning(
				{
					...registry,
					providers: () => [
						...new Set([
							...registry.providers(),
							...yards.map(({ providerId }) => providerId),
						]),
					],
				},
				{ ...scope, ...(running && { running }) },
			);
			const refusal = governed.refusal;
			if (!refusal) return registry;
			return {
				...governed,
				providers: () => registry.providers(),
				refusal: (id, resource) => refusal(actual(id), resource),
			};
		},
	};
}
