import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { CommandResult, VerbRunInput } from "@hobo/commands";
import { inspectSourceCommand } from "@hobo/commands/inspect-source";
import { createCommandShell } from "@hobo/commands/shell";
import {
	checkoutInventory,
	composeGuidance,
	parseCheckoutReview,
} from "./checkout-inventory.js";
import { composeInventory } from "./compose-inventory.js";
import {
	type Inventory,
	type InventoryEntry,
	readBoundedText,
} from "./import-inventory.js";
import {
	cloneAsJson,
	isJsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";
import {
	dependencyOrder,
	downtimeAssumptions,
	type MigrationSource,
	migrationSteps,
} from "./migration-plan.js";
import { providerInventory } from "./provider-inventory.js";

function migrationReview(
	source: MigrationSource,
	inventory: Inventory,
	extra: Readonly<Record<string, JsonValue>> = {},
): CommandResult {
	const ordered = dependencyOrder(inventory);
	if ("cycle" in ordered)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_IMPORT_DEPENDENCY_CYCLE",
			message: `These resources depend on each other in a loop: ${ordered.cycle.join(" -> ")}. In a copy of the export, remove a dependency that is not needed at startup, then inspect again.`,
		};
	const { order } = ordered;
	const entries = inventory.entries().sort((a, b) => a.id.localeCompare(b.id));
	const assumptions = downtimeAssumptions(inventory);
	const steps = migrationSteps[source];
	const inventoryDigest = `sha256:${createHash("sha256").update(JSON.stringify({ entries, order })).digest("hex")}`;
	const blocked = (entry: InventoryEntry) =>
		entry.disposition === "unsupported" || entry.kind === "secret-reference";
	const blockers = entries
		.filter(blocked)
		.map(({ id, reason }) => ({ id, instruction: reason }));
	const section = (title: string, listed: readonly InventoryEntry[]) =>
		listed.length > 0
			? [
					title,
					...listed.map(
						({ id, kind, disposition, reason }) =>
							`  ${id} (${kind}, ${disposition}): ${reason}`,
					),
				]
			: [];
	const backup = "Required before moving databases or volumes.";
	const dataTransfer = "Owner-managed backup and verified independent restore.";
	const dnsOwner = "unverified";
	const abort =
		"Stop if a blocker remains or a restore or health check fails. Leave the source route in place.";
	const rollback =
		"Keep the source running and retain its route until the destination passes its health checks.";
	return {
		status: "review",
		message: [
			"Migration review. No changes were made.",
			...section("Resolve before apply:", entries.filter(blocked)),
			...section(
				"Ready to review:",
				entries.filter((entry) => !blocked(entry)),
			),
			"Dependency order:",
			...order.map(
				({ id, after }, index) =>
					`  ${index + 1}. ${id}${after.length > 0 ? ` (after ${after.join(", ")})` : ""}`,
			),
			`Steps for this ${source} source:`,
			...steps.map((step, index) => `  ${index + 1}. ${step}`),
			"Data size and downtime: unknown until measured in a rehearsal.",
			"Downtime assumptions:",
			...assumptions.map((assumption) => `  ${assumption}`),
			`DNS owner: ${dnsOwner}`,
			`Data transfer: ${dataTransfer}`,
			`Backup: ${backup}`,
			`Abort: ${abort}`,
			`Rollback: ${rollback}`,
		].join("\n"),
		data: {
			...extra,
			inventoryDigest,
			entries,
			source,
			plan: {
				id: `${source}-migration-review`,
				blockers,
				dependencyOrder: order,
				steps: [...steps],
				downtimeAssumptions: assumptions,
				dnsOwner,
				dataTransfer,
				abort,
			},
			applyReady: false,
			ownership: "source-owner",
			dataSize: "unknown",
			downtime: "unknown",
			backup,
			rollback,
		},
	};
}

async function inspectCheckout(
	input: VerbRunInput<"inspect">,
): Promise<CommandResult> {
	const result = await inspectSourceCommand(input);
	if (result.data === undefined) {
		const guidance = await composeGuidance(input.context.cwd);
		return guidance
			? { ...result, message: `${result.message} ${guidance}` }
			: result;
	}
	const checkout = cloneAsJson(result.data);
	const review = parseCheckoutReview(
		checkout,
		input.args.find((arg) => arg.startsWith("image="))?.slice("image=".length),
	);
	if (!review || review.kind === "bindle") return result;
	return migrationReview(
		"checkout",
		await checkoutInventory(input.context.cwd, review),
		{ checkout },
	);
}

const exportSources = [
	"compose",
	"railway",
	"vercel",
	"coolify",
	"dokploy",
] as const;

async function inspectImport(
	input: VerbRunInput<"inspect">,
): Promise<CommandResult> {
	const [file, sourceArg] = input.args.slice(1);
	if (!file?.startsWith("file=")) return inspectCheckout(input);
	const stated = exportSources.find((name) => sourceArg === `source=${name}`);
	const understood =
		input.args.length <= 3 && (sourceArg === undefined || stated !== undefined);
	const text = understood
		? await readBoundedText(
				resolve(input.context.cwd, file.slice("file=".length)),
			).catch(() => undefined)
		: undefined;
	if (stated === "railway" || stated === "vercel") {
		const exported = parseJsonValue(text ?? "");
		const inventory = isJsonObject(exported)
			? providerInventory(exported, stated)
			: undefined;
		if (inventory) return migrationReview(stated, inventory);
	} else {
		const review = composeInventory(text ?? "", stated);
		if (review)
			return migrationReview(review.platform ?? "compose", review.inventory);
	}
	return {
		ok: false,
		status: "refused",
		code: "HOBO_IMPORT_INVENTORY_INVALID",
		message:
			"Provide a local JSON export under one megabyte using hobo import inspect file=<path> with source=railway or source=vercel for normalized provider exports, or source=compose, source=coolify or source=dokploy to state where a Compose export runs.",
	};
}

export function runImportInspection(
	args: readonly string[],
): ReturnType<ReturnType<typeof createCommandShell>["run"]> {
	return createCommandShell({
		commands: { import: { run: inspectImport } },
		contextFactory: async ({ cwd }) => ({
			cwd,
			projectDir: null,
			identity: null,
			clients: { runtime: "offline", readApi: "offline" },
		}),
	}).run(args);
}
