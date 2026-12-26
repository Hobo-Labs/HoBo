import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	asList,
	asObject,
	asText,
	type JsonValue,
} from "../ci/attestation.mts";
import { type Lane, loadLanes } from "../ci/ci-lanes.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

const PUBLISHING_SCOPES = [
	"packages",
	"pages",
	"contents",
	"id-token",
	"attestations",
] as const;

export const NO_PULL_REQUEST_CHECK = {
	"app-credentials.yml#app-credentials":
		"deposits a credential and builds nothing",
	"cd-site.yml#publish":
		"promotes the candidate that cd-site.yml#candidate built",
	"ci-deps-publish.yml#runner-image":
		"the image build is bounded at 900 seconds, over the 480 a lane may take; run the ci-runner-image lane by hand",
	"examples-e2e.yml#hello-bindle-fixture":
		"runs a simulated fixture and publishes nothing",
	"examples-e2e.yml#hello-bindle-fixture-quarantine":
		"runs a simulated fixture and publishes nothing",
	"hobo-ci.yml#lint-cache-seed":
		"saves a cache; the pull request lint lane runs the same command",
	"hosting-evidence.yml#observe": "reads provider metadata and builds nothing",
	"provider-ledger.yml#ledger": "records runner minutes and builds nothing",
	"relay-deploy.yml#app-credentials":
		"deposits a credential and builds nothing",
	"release-hobo.yml#release-github":
		"publishes the artifacts the earlier release jobs built",
	"release-hobo.yml#release-npm":
		"publishes the archives that release-oci-build-tag packed and verified",
	"release-hobo.yml#release-publish":
		"publishes the images that release-oci-build-tag built",
	"release-hobo.yml#release-publish-cli":
		"publishes the images that release-oci-build-cli built",
	"release-hobo.yml#release-runner-controller":
		"signs and publishes the controller that release-runner-controller-build built",
	"release-hobo.yml#release-tag":
		"tags the artifacts the earlier release jobs built",
} satisfies Readonly<Record<string, string>>;

function names(value: JsonValue | undefined): readonly string[] {
	const text = asText(value);
	if (text !== undefined) return [text];
	return (asList(value) ?? []).flatMap((entry) => asText(entry) ?? []);
}

export function artifactJobs(text: string): readonly string[] {
	const root = asObject(workflowDocument(text));
	const jobs = asObject(root?.jobs) ?? {};
	const publishes = (id: string) => {
		const granted = asObject(jobs[id])?.permissions ?? root?.permissions;
		const scopes = asObject(granted);
		return (
			asText(granted) === "write-all" ||
			PUBLISHING_SCOPES.some((scope) => asText(scopes?.[scope]) === "write")
		);
	};
	const uploads = (id: string) =>
		(asList(asObject(jobs[id])?.steps) ?? []).some((step) =>
			asText(asObject(step)?.uses)?.startsWith("actions/upload-artifact@"),
		);
	const found = new Set(Object.keys(jobs).filter(publishes));
	const reached = new Set(found);
	for (const id of reached)
		for (const needed of names(asObject(jobs[id])?.needs)) {
			reached.add(needed);
			if (uploads(needed)) found.add(needed);
		}
	return [...found].sort();
}

export function postMergeArtifactFindings(
	workflows: ReadonlyMap<string, string>,
	lanes: readonly Pick<Lane, "events" | "from">[],
	reasons: Readonly<Record<string, string>> = NO_PULL_REQUEST_CHECK,
): readonly string[] {
	const checked = new Set(
		lanes
			.filter(({ events }) => events.includes("pull_request"))
			.flatMap(({ from }) => from)
			.map((source) => source.replace(/^\.github\/workflows\//u, "")),
	);
	const artifacts = new Set(
		[...workflows].flatMap(([file, text]) =>
			artifactJobs(text).map((id) => `${file}#${id}`),
		),
	);
	return [
		...[...artifacts]
			.filter((job) => !checked.has(job) && !Object.hasOwn(reasons, job))
			.map(
				(job) =>
					`${job}: builds or publishes an artifact no pull request checks; name it in the "from" of a pull request lane that builds it, or record why not in scripts/checks/post-merge-artifacts.mts`,
			),
		...Object.keys(reasons)
			.filter((job) => !artifacts.has(job) || checked.has(job))
			.map(
				(job) =>
					`${job}: scripts/checks/post-merge-artifacts.mts excuses it, but it ${checked.has(job) ? "has a pull request lane" : "is not a job that builds or publishes an artifact"}; remove the entry`,
			),
	];
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const directory = join(import.meta.dirname, "../../.github/workflows");
	const workflows = new Map(
		readdirSync(directory)
			.filter((name) => /\.ya?ml$/u.test(name))
			.map((name) => [name, readFileSync(join(directory, name), "utf8")]),
	);
	const findings = postMergeArtifactFindings(workflows, loadLanes());
	for (const finding of findings) console.error(finding);
	console.log(
		`post-merge artifacts: ${workflows.size} workflows checked, ${findings.length} findings`,
	);
	if (findings.length > 0) process.exitCode = 1;
}
