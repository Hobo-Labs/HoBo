import { CueConstraintError, type CueViolation } from "@hobo/core/cue";
import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import { parseExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import { quoteShellString } from "@hobo/core/source-literals";
import {
	checkContributedApp,
	type ParsedContributedApp,
} from "./_generated/cue/contributed_app/parse.js";
import { ContributedApp as validateContributedApp } from "./_generated/cue/contributed_app/validate.js";
import { type AppProblem, credentialProblems } from "./credentials.js";

export const CONTRIBUTED_APP_VERSION = "hobo.contributed-app/v1";
const LONGEST = 20_000;

const validate: typeof validateContributedApp & {
	errors?: readonly FormatError[] | null;
} = validateContributedApp;

type Target = ParsedContributedApp["targets"][number];

export type ContributedApp = Omit<ParsedContributedApp, "targets"> &
	Readonly<{
		targets: readonly (Omit<Target, "evidence"> &
			Readonly<{ evidence: ParsedExecutionEvidence }>)[];
	}>;

export type ContributedAppCheck =
	| Readonly<{ ok: true; app: ContributedApp }>
	| Readonly<{ ok: false; problems: readonly AppProblem[] }>;

type FormatError = Readonly<{
	instancePath: string;
	keyword: string;
	message: string;
	params: Readonly<{ additionalProperty?: string; missingProperty?: string }>;
}>;

function formatProblem({
	instancePath: path,
	keyword,
	message,
	params: { additionalProperty, missingProperty },
}: FormatError): AppProblem {
	if (additionalProperty !== undefined)
		return {
			path: `${path}/${additionalProperty}`,
			message: "is not a field of this format; remove it",
		};
	if (missingProperty !== undefined)
		return { path: `${path}/${missingProperty}`, message: "is missing" };
	if (keyword === "pattern")
		return {
			path,
			message:
				"has a form this field doesn’t allow; see contributed_app.cue in packages/internal/manifest/contribution/data-models",
		};
	if (keyword === "not")
		return {
			path,
			message: path.endsWith("/reference")
				? "names a secret that HoBo keeps for itself; pick another name"
				: "can’t say verified, certified, official or endorsed, or mix look-alike letters",
		};
	return { path, message };
}

function formatProblems(
	value: JsonObject,
	violations: readonly CueViolation[],
): readonly AppProblem[] {
	if (validate(value) || !validate.errors)
		return violations.map(({ path, message }) => ({ path, message }));
	return validate.errors.map(formatProblem);
}

function evidenceOf(
	{ evidence }: Target,
	path: string,
): ParsedExecutionEvidence | AppProblem[] {
	if (Object.hasOwn(evidence, "run"))
		return [
			{
				path: `${path}/run`,
				message: "comes only from a test that HoBo recorded; remove it",
			},
		];
	try {
		return parseExecutionEvidence(evidence);
	} catch (error) {
		if (!(error instanceof CueConstraintError)) throw error;
		return error.violations.map(({ path: at, message }) => ({
			path: path + at,
			message,
		}));
	}
}

function repeats(
	values: readonly string[],
	at: (index: number) => string,
): AppProblem[] {
	return values.flatMap((value, index) => {
		const first = values.indexOf(value);
		return first === index
			? []
			: [{ path: at(index), message: `repeats "${value}" from ${at(first)}` }];
	});
}

function referenceProblems(app: ParsedContributedApp): AppProblem[] {
	const { credentials, generatedSecrets, outputs, settings } = app;
	const targets = app.targets.map(({ id }) => id);
	const probed = app.health.map(({ target }) => target);
	const references = [...credentials, ...generatedSecrets].map(
		({ reference }) => reference,
	);
	return [
		...repeats(targets, (index) => `/targets/${index}/id`),
		...targets.flatMap((id, index) =>
			probed.includes(id)
				? []
				: [
						{
							path: "/health",
							message: `needs a probe for "${id}" from /targets/${index}/id`,
						},
					],
		),
		...probed.flatMap((target, index) =>
			targets.includes(target)
				? []
				: [
						{
							path: `/health/${index}/target`,
							message: `names no target in this file: ${target}`,
						},
					],
		),
		...repeats(references, (index) =>
			index < credentials.length
				? `/credentials/${index}/reference`
				: `/generatedSecrets/${index - credentials.length}/reference`,
		),
		...outputs.flatMap(({ reference }, index) =>
			reference === undefined || references.includes(reference)
				? []
				: [
						{
							path: `/outputs/${index}/reference`,
							message:
								"names no entry in credentials or generatedSecrets of this file",
						},
					],
		),
		...settings.flatMap(({ options, standard }, index) =>
			options.some((option) => option === standard)
				? []
				: [
						{
							path: `/settings/${index}/standard`,
							message: "is not one of the options",
						},
					],
		),
	];
}

const refused = (problems: readonly AppProblem[]): ContributedAppCheck => ({
	ok: false,
	problems,
});

function parseJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export function readContributedApp(text: string): ContributedAppCheck {
	if (text.length > LONGEST)
		return refused([
			{ path: "", message: `is longer than ${LONGEST} characters` },
		]);
	const value = parseJson(text);
	if (value === undefined)
		return refused([{ path: "", message: "is not valid JSON" }]);
	if (!isJsonObject(value) || value.schemaVersion !== CONTRIBUTED_APP_VERSION)
		return refused([
			{
				path: "/schemaVersion",
				message: `is not supported; HoBo reads ${CONTRIBUTED_APP_VERSION}`,
			},
		]);
	const leaked = credentialProblems(value);
	if (leaked.length > 0) return refused(leaked);
	const checked = checkContributedApp(value);
	if (!checked.ok) return refused(formatProblems(value, checked.violations));

	const problems = referenceProblems(checked.value);
	const targets = checked.value.targets.flatMap((target, index) => {
		const evidence = evidenceOf(target, `/targets/${index}/evidence`);
		if (!Array.isArray(evidence)) return [{ ...target, evidence }];
		problems.push(...evidence);
		return [];
	});
	return problems.length > 0
		? refused(problems)
		: { ok: true, app: { ...checked.value, targets } };
}

export type AppCommands = Readonly<{ start: string; remove: string }>;

export function appCommands(
	{ id, folder, source }: Pick<ContributedApp, "id" | "folder" | "source">,
	hobo: string,
	directory?: string,
): AppCommands {
	const fetched = directory === undefined ? source : undefined;
	const root = fetched ? id : (directory ?? ".");
	const app = quoteShellString(folder === "." ? root : `${root}/${folder}`);
	const start = `${hobo} up --cwd ${app}`;
	return {
		start: fetched
			? [
					`git clone --no-checkout ${quoteShellString(fetched.repository)} ${id}`,
					`git -C ${id} checkout --detach ${quoteShellString(`${fetched.revision}^{commit}`)}`,
					start,
				].join(" && ")
			: start,
		remove: `${hobo} down --cwd ${app}`,
	};
}
