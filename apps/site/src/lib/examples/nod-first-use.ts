import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pinnedRevision } from "@hobo/example-nod/src/pinned-revision.ts";
import type { RecordingStepId } from "../../_generated/cue/data_models/types.js";
import {
	captionsFile,
	checkFirstUse,
	coversGuide,
	stepImage,
	videoFile,
} from "./first-use-recording.js";
import { nodBundle } from "./live/nod-release.js";

export const guide = {
	version: 1,
	checkedOn: "2026-12-26",
	retestOn: "2027-01-25",
	hoboRevision: "8faeb230bc099f5e55459938c445e0c85421329b",
	nodRevision: "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
} as const;

export const nodChanged = guide.nodRevision !== pinnedRevision;

export const commands = {
	"sign-in": `git clone --depth 1 --recurse-submodules --shallow-submodules https://github.com/Hobo-Labs/HoBo.git
cd HoBo
pnpm --filter hobo-design --filter '@hobo/example-nod...' --filter '@hobo/cli...' install --frozen-lockfile --ignore-scripts
pnpm exec turbo run build --filter=@hobo/example-nod --filter=@hobo/cli
chmod +x apps/cli/dist/bin/hobo-launcher.js
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/apps/cli/dist/bin/hobo-launcher.js" "$HOME/.local/bin/hobo"
export PATH="$HOME/.local/bin:$PATH"
cd examples/nod`,
	progress: `export HOBO_HOME="\${HOBO_HOME:-$HOME/.hobo}"
node prepare.mts --approve-local --home "$HOBO_HOME"
hobo doctor
hobo up`,
	reopen: `hobo down
hobo up`,
	export: `export HOBO_HOME="\${HOBO_HOME:-$HOME/.hobo}"
pnpm --silent backup run --home "$HOBO_HOME"
pnpm --silent export create --home "$HOBO_HOME"
pnpm --silent export create --home "$HOBO_HOME" --approve <value>
pnpm --silent export retrieve --home "$HOBO_HOME" --export <ID> --to /absolute/folder`,
	removal: `hobo down --delete --what-if
hobo down --delete`,
} as const satisfies Partial<Record<RecordingStepId, string>>;

export const commandCount = (text: string) => text.split("\n").length;

const folder = "src/evidence/nod-first-use";
const addresses = import.meta.glob<string>("../../evidence/nod-first-use/*", {
	eager: true,
	query: "?url&no-inline",
	import: "default",
});

function readRecording() {
	const path = resolve(folder);
	if (!existsSync(path)) {
		if (Object.keys(addresses).length === 0) return undefined;
		throw new Error(`Build the site from apps/site to check ${folder}.`);
	}
	const check = checkFirstUse(
		new Map(
			readdirSync(path).map((name) => [name, readFileSync(join(path, name))]),
		),
	);
	if (!("recording" in check))
		throw new Error(
			`The recording in ${folder} can’t be published:\n${check.problems.join("\n")}`,
		);
	return check.recording;
}

const published = readRecording();
const addressOf = (name: string) =>
	addresses[`../../evidence/nod-first-use/${name}`];

export const recording = published && {
	...published,
	current: coversGuide(published, {
		guideVersion: guide.version,
		nodRevision: pinnedRevision,
		bundle: nodBundle,
	}),
	elapsedMs: Date.parse(published.endedAt) - Date.parse(published.startedAt),
	video: addressOf(videoFile),
	captions: addressOf(captionsFile),
	image: (id: RecordingStepId) => addressOf(stepImage(id)),
};

export function duration(ms: number) {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	return [
		hours && `${hours} h`,
		minutes % 60 && `${minutes % 60} min`,
		(seconds % 60 || seconds === 0) && `${seconds % 60} s`,
	]
		.filter(Boolean)
		.join(" ");
}

export function stepSpan(id: RecordingStepId) {
	if (!published) return undefined;
	const at = published.steps.findIndex((step) => step.id === id);
	const step = published.steps[at];
	if (!step) return undefined;
	const next = published.steps[at + 1]?.startsAtMs;
	const end = next ?? published.durationMs;
	const removed = published.cuts
		.filter(
			({ atMs }) =>
				step.startsAtMs <= atMs && (next === undefined || atMs < next),
		)
		.reduce((sum, { removedMs }) => sum + removedMs, 0);
	return { ...step, elapsedMs: end - step.startsAtMs + removed };
}
