import { createHash } from "node:crypto";
import { CueConstraintError } from "@hobo/core/cue";
import { compareSemver, type Semver, semver } from "@hobo/core/order";
import {
	type ContributedApp,
	readContributedApp,
} from "@hobo/manifest-contribution";
import {
	parseProviderManifest,
	providerFromManifest,
} from "@hobo/manifest-provider";
import {
	type ParsedCatalogEntry,
	parseCatalogEntry,
} from "../_generated/cue/catalogs/parse.js";
import type {
	CatalogEntry,
	EntryKind,
} from "../_generated/cue/catalogs/types.js";
import {
	definitionsFor,
	type ResourceDefinition,
	registeredCapabilityVersion,
	registerProviderFact,
} from "../registry/catalog.js";
import { CatalogError } from "./errors.js";

export function contentDigest(content: string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function manifestOf(content: string) {
	const parsed = parseProviderManifest(content, "yaml");
	if (!parsed.ok) throw invalidContent(parsed.issues);
	return parsed.manifest;
}

function line(text: string, limit: number): string {
	const words = text.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
	return [...words].slice(0, limit).join("").trim();
}

const invalidContent = (
	problems: readonly { readonly path: string; readonly message: string }[],
) =>
	new CatalogError(
		"content-invalid",
		problems
			.slice(0, 5)
			.map(({ path, message }) => (path ? `${path}: ${message}` : message))
			.join("; "),
	);

function checkedEntry(
	kind: EntryKind,
	content: string,
	about: { id: string | undefined; title: string; summary: string },
): ParsedCatalogEntry {
	try {
		return parseCatalogEntry({
			...about,
			kind,
			content,
			digest: contentDigest(content),
		});
	} catch (error) {
		throw error instanceof CueConstraintError
			? new CatalogError(
					"content-invalid",
					`it does not fit a catalog entry: ${error.message}`,
				)
			: error;
	}
}

export function providerEntry(manifest: string): ParsedCatalogEntry {
	const content = manifest.replaceAll("\r\n", "\n");
	const { provider } = manifestOf(content);
	if (providerDefinitions(content).length === 0)
		throw new CatalogError(
			"content-invalid",
			"capabilities.mappings: declare at least one capability",
		);
	return checkedEntry("provider", content, {
		id: provider?.id,
		title: line(provider?.displayName ?? "", 80),
		summary: line(provider?.description ?? "", 240),
	});
}

function listedApp(content: string): ContributedApp {
	const check = readContributedApp(content);
	if (!check.ok) throw invalidContent(check.problems);
	return check.app;
}

function releaseOf({ version }: ContributedApp): Semver {
	try {
		return semver(version);
	} catch {
		throw new CatalogError(
			"content-invalid",
			"/version: write a semantic version, such as 1.0.0",
		);
	}
}

export function appEntry(listing: string): ParsedCatalogEntry {
	const app = listedApp(listing);
	if (app.source === undefined)
		throw new CatalogError(
			"content-invalid",
			"/source: name the repository and the full commit that hold the app",
		);
	releaseOf(app);
	return checkedEntry("template", JSON.stringify(app), {
		id: app.id,
		title: line(app.title, 80),
		summary: line(app.outcome, 240),
	});
}

export function requireNewerVersion(
	held: CatalogEntry,
	next: CatalogEntry,
): void {
	if (held.kind !== "template" || next.kind !== "template") return;
	const before = readContributedApp(held.content);
	if (
		before.ok &&
		compareSemver(releaseOf(listedApp(next.content)), releaseOf(before.app)) <=
			0
	)
		throw new CatalogError(
			"content-invalid",
			`/version: write a version higher than ${before.app.version}, the one listed now`,
		);
}

export function providerDefinitions(content: string): ResourceDefinition[] {
	return definitionsFor(providerFromManifest(manifestOf(content)));
}

export function readableDefinitions({
	kind,
	content,
}: Pick<CatalogEntry, "kind" | "content">): ResourceDefinition[] {
	if (kind !== "provider") return [];
	try {
		return providerDefinitions(content);
	} catch (error) {
		if (error instanceof CatalogError) return [];
		throw error;
	}
}

export function entryVersion(entry: CatalogEntry): string | undefined {
	return readableDefinitions(entry).length === 0
		? undefined
		: registeredCapabilityVersion(
				registerProviderFact(providerFromManifest(manifestOf(entry.content)))
					.data,
			)?.version;
}

export function verified(entry: CatalogEntry): boolean {
	return entry.digest === contentDigest(entry.content);
}
