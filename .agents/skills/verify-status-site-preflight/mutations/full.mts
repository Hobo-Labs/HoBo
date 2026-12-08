import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"duplicate-guard",
		"if (slugs.has(slug)) {",
		"if (false) {"
	],
	[
		"slug-guard",
		"if (!SLUG_PATTERN.test(slug) || slug.includes(\"..\")) {",
		"if (false) {"
	],
	[
		"early-root",
		"const slugs = new Set<string>();",
		"mkdirSync(options.rootDir, { recursive: true });\n\tconst slugs = new Set<string>();"
	],
	[
		"lazy-validation",
		"const prepared = options.pages.map((page) => {\n\t\tconst slug = slugFor(page);\n\t\tif (slugs.has(slug)) {\n\t\t\tthrow new TypeError(`duplicate status site slug \"${slug}\"`);\n\t\t}\n\t\tslugs.add(slug);\n\t\treturn { page, slug };\n\t});",
		"const prepared = (function* () {\n\t\tfor (const page of options.pages) {\n\t\t\tconst slug = slugFor(page);\n\t\t\tif (slugs.has(slug)) {\n\t\t\t\tthrow new TypeError(`duplicate status site slug \"${slug}\"`);\n\t\t\t}\n\t\t\tslugs.add(slug);\n\t\t\tyield { page, slug };\n\t\t}\n\t})();"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-status-site-preflight",
	prefix: "hobo-status-site-preflight-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		STATUS_SITE_PREFLIGHT_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/observability/status-page", "status-page", "src/site.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/site-preflight.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("STATUS_SITE_PREFLIGHT_MUTATION_WORKERS", 2),
});
