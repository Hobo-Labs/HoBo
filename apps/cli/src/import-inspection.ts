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
import {
	composeInventory,
	resolveComposeDefaults,
} from "./compose-inventory.js";
import {
	type InventoryEntry,
	readBoundedText,
	reasons,
	resourceName,
} from "./import-inventory.js";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";

function providerInventory(input: JsonObject, source: "railway" | "vercel") {
	if (input.source !== source) return undefined;
	const groups = [
		[
			"services",
			"service",
			"web",
			"recreate",
			"Review and redeploy the application at the destination.",
		],
		["volumes", "volume", "volume", "move-separately", reasons.volume],
		["databases", "database", "database", "move-separately", reasons.database],
		[
			"environmentNames",
			"secret",
			"secret-reference",
			"unsupported",
			"Reauthorize this setting privately with the destination owner.",
		],
		[
			"domains",
			"hostname",
			"hostname",
			"adopt",
			"Confirm the DNS owner and keep the source route until cutover.",
		],
		[
			"functions",
			"function",
			"worker",
			"unsupported",
			"Review runtime compatibility and recreate the function manually.",
		],
	] as const;
	const entries: InventoryEntry[] = [];
	for (const [field, prefix, kind, disposition, reason] of groups) {
		const names =
			(Object.hasOwn(input, field) ? input[field] : undefined) ?? [];
		if (!Array.isArray(names)) return undefined;
		if (new Set(names).size !== names.length) return undefined;
		for (const name of names) {
			if (!isJsonString(name) || !resourceName.test(name)) return undefined;
			entries.push({ id: `${prefix}/${name}`, kind, disposition, reason });
		}
	}
	return entries.some((entry) => entry.id.startsWith("service/"))
		? entries
		: undefined;
}

const sourceGuides = {
	railway:
		"Review service start commands and volume ownership in the source project.",
	vercel:
		"Review the framework runtime, functions and external data providers separately.",
	checkout:
		"Review the detected build settings and the declared settings, volumes and schedules.",
	compose:
		"Review named volumes, image sources and any host-specific mounts. Check build arguments without a value by hand, because Compose leaves them out of the export.",
} as const;

function migrationReview(
	source: keyof typeof sourceGuides,
	found: readonly InventoryEntry[],
	extra: Readonly<Record<string, JsonValue>> = {},
): CommandResult {
	const entries = [...found].sort((a, b) => a.id.localeCompare(b.id));
	const inventoryDigest = `sha256:${createHash("sha256").update(JSON.stringify(entries)).digest("hex")}`;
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
			`Source: ${sourceGuides[source]}`,
			"Data size and downtime: unknown until measured in a rehearsal.",
			`Backup: ${backup}`,
			`Rollback: ${rollback}`,
		].join("\n"),
		data: {
			...extra,
			inventoryDigest,
			entries,
			source,
			plan: {
				id: `${source}-migration-review`,
				sourceGuide: sourceGuides[source],
				blockers,
				steps: [
					"Confirm source and DNS ownership.",
					"Reauthorize required settings through the destination owner.",
					"Export and independently verify a restore for each database or named volume.",
					"Recreate compatible services and run destination health checks.",
					"Measure downtime in rehearsal before switching the source route.",
				],
				dnsOwner: "unverified",
				dataTransfer: "Owner-managed backup and verified independent restore.",
				abort:
					"Stop if a blocker remains or a restore or health check fails. Leave the source route in place.",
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

async function inspectImport(
	input: VerbRunInput<"inspect">,
): Promise<CommandResult> {
	const [file, sourceArg] = input.args.slice(1);
	if (!file?.startsWith("file=")) return inspectCheckout(input);
	const source =
		sourceArg === undefined
			? "compose"
			: sourceArg === "source=railway"
				? "railway"
				: sourceArg === "source=vercel"
					? "vercel"
					: undefined;
	const text =
		source && input.args.length <= 3
			? await readBoundedText(
					resolve(input.context.cwd, file.slice("file=".length)),
				).catch(() => undefined)
			: undefined;
	const exported = parseJsonValue(
		source === "compose" ? resolveComposeDefaults(text ?? "") : (text ?? ""),
	);
	const entries =
		source && isJsonObject(exported)
			? source === "compose"
				? composeInventory(exported)
				: providerInventory(exported, source)
			: undefined;
	if (!source || !entries)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_IMPORT_INVENTORY_INVALID",
			message:
				"Provide a local JSON export under one megabyte using hobo import inspect file=<path> with source=railway or source=vercel for normalized provider exports.",
		};
	return migrationReview(source, entries);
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
