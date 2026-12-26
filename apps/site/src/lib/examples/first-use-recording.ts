import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { CueConstraintError } from "@hobo/core/cue";
import { LIVE_RUN_WINDOW_MS } from "@hobo/core/execution-evidence";
import { CREDENTIAL_PATTERNS, redactMatches } from "@hobo/redaction";
import {
	type ParsedFirstUseRecording,
	parseFirstUseRecording,
} from "../../_generated/cue/data_models/parse.js";
import type { RecordingStepId } from "../../_generated/cue/data_models/types.js";

export const firstUseSteps = [
	"example",
	"sign-in",
	"price",
	"progress",
	"conversation",
	"reopen",
	"export",
	"removal",
] as const satisfies readonly RecordingStepId[];

export const recordingFile = "recording.json";
export const videoFile = "walkthrough.mp4";
export const captionsFile = "captions.vtt";
export const stepImage = (id: RecordingStepId) => `step-${id}.png`;

const mediaFiles = [videoFile, captionsFile, ...firstUseSteps.map(stepImage)];
const publicHosts: ReadonlySet<string> = new Set([
	"github.com",
	"hobo-labs.github.io",
	"n8n.io",
	"nod.n8n.io",
]);
const personalDetails = [
	["an email address", /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/iu],
	["a phone number", /(?<![\w.:-])\+?\d(?:[ ().-]{0,2}\d){8,14}(?![\w:-])/u],
	["an IP address", /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/u],
	[
		"an IP address",
		/(?<![\w:])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}::|(?:[0-9a-f]{1,4}:){7}[0-9a-f])/iu,
	],
	["a home folder", /(?:\/home|\/Users|\\Users)[/\\][^\s/\\]+/u],
] as const;
const imageChunks: ReadonlySet<string> = new Set([
	"IHDR",
	"PLTE",
	"IDAT",
	"IEND",
	"tRNS",
	"sRGB",
	"gAMA",
	"cHRM",
	"pHYs",
]);
const videoBoxes: ReadonlySet<string> = new Set([
	"ftyp",
	"moov",
	"mdat",
	"free",
]);
const emptyVideoMetadata = Buffer.from(
	"0000003d75647461000000356d657461000000000000002168646c7200000000000000006d6469726170706c00000000000000000000000008696c7374",
	"hex",
).toString("latin1");
const pngSignature = "89504e470d0a1a0a";
const webAddress =
	/\b([a-z][a-z0-9+.-]*:\/\/)[^\s<>"']+|(?<![\w@./-])(?:[a-z0-9-]+\.)+(?!(?:json|md|mts|sh)\b)[a-z]{2,}(?![\w-])(?:[:/][^\s<>"']*)?/giu;
const secondMs = 1000;

export type RecordingFiles = ReadonlyMap<string, Uint8Array>;
export type FirstUseCheck =
	| { readonly recording: ParsedFirstUseRecording; readonly problems: [] }
	| { readonly problems: readonly [string, ...string[]] };
type Cue = { readonly startMs: number; readonly endMs: number };

export const digestOf = (bytes: Uint8Array) =>
	`sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const utf8 = (bytes: Uint8Array | undefined) =>
	new TextDecoder().decode(bytes ?? new Uint8Array());

const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

const isDay = (day: string) => {
	const time = Date.parse(day);
	return Number.isFinite(time) && dayOf(time) === day;
};

function textProblems(at: string, text: string) {
	const found: string[] = [];
	if (redactMatches(text, CREDENTIAL_PATTERNS) !== text)
		found.push(`${at} looks like it holds a credential.`);
	for (const [name, pattern] of personalDetails)
		if (pattern.test(text)) found.push(`${at} looks like it holds ${name}.`);
	for (const [address, scheme] of text.matchAll(webAddress)) {
		const url = URL.parse(scheme ? address : `https://${address}`);
		if (
			url?.protocol !== "https:" ||
			!publicHosts.has(url.host) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			found.push(
				`${at} holds an address that is not a plain public HoBo or Nod page.`,
			);
	}
	return found;
}

function cueTime(text: string) {
	const [, hours = "0", minutes, seconds, ms] =
		/^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/u.exec(text) ?? [];
	return minutes === undefined
		? Number.NaN
		: (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) *
				secondMs +
				Number(ms);
}

function readCues(captions: string): Cue[] {
	return captions
		.replace(/\r\n?/gu, "\n")
		.split(/\n{2,}/u)
		.slice(1)
		.flatMap((block) => {
			const lines = block.trim().split("\n");
			const first = lines[0] ?? "";
			if (/^(?:NOTE(?:[ \t]|$)|STYLE$|REGION$)/u.test(first)) return [];
			const at = first.includes("-->") ? 0 : 1;
			const timing = lines[at] ?? "";
			if (
				!timing.includes("-->") ||
				!lines
					.slice(at + 1)
					.join("")
					.trim()
			)
				return [];
			const [start = "", end = ""] = timing.split("-->");
			return [
				{
					startMs: cueTime(start.trim()),
					endMs: cueTime(end.trim().split(/\s/u)[0] ?? ""),
				},
			];
		});
}

function captionProblems(
	{ steps, durationMs }: ParsedFirstUseRecording,
	captions: string,
) {
	if (!/^\uFEFF?WEBVTT(?:[ \t\r\n]|$)/u.test(captions))
		return [`${captionsFile} is not a WebVTT file.`];
	const cues = readCues(captions);
	if (
		cues.some(({ startMs, endMs }) => !(startMs < endMs && endMs <= durationMs))
	)
		return [`${captionsFile} has a caption outside the video.`];
	return steps
		.filter(({ startsAtMs }, index) => {
			const end = steps[index + 1]?.startsAtMs ?? durationMs;
			return !cues.some(
				({ startMs }) => startsAtMs <= startMs && startMs < end,
			);
		})
		.map(({ id }) => `The step ${id} has no caption.`);
}

function imageProblems(name: string, bytes: Uint8Array) {
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.toString("hex", 0, 8) !== pngSignature)
		return [`${name} is not a PNG image.`];
	const invalid = [`${name} is not a complete PNG image.`];
	let hasPixels = false;
	for (let at = 8; at + 12 <= view.length; ) {
		const size = view.readUInt32BE(at);
		const end = at + 12 + size;
		if (end > view.length) return invalid;
		const kind = view.toString("latin1", at + 4, at + 8);
		if (!imageChunks.has(kind))
			return [`${name} holds extra data (${kind}). Save it without metadata.`];
		if (crc32(view.subarray(at + 4, end - 4)) !== view.readUInt32BE(end - 4))
			return invalid;
		if ((at === 8) !== (kind === "IHDR")) return invalid;
		if (
			kind === "IHDR" &&
			(size !== 13 || !view.readUInt32BE(at + 8) || !view.readUInt32BE(at + 12))
		)
			return invalid;
		if (kind === "IDAT" && size > 0) hasPixels = true;
		if (kind === "IEND")
			return hasPixels && size === 0 && end === view.length ? [] : invalid;
		at = end;
	}
	return invalid;
}

function* childBoxes(view: Buffer, kind: string) {
	for (let at = 0; at + 8 <= view.length; ) {
		const size = view.readUInt32BE(at);
		if (size < 8 || at + size > view.length) return;
		if (view.toString("latin1", at + 4, at + 8) === kind)
			yield view.subarray(at + 8, at + size);
		at += size;
	}
}

function hasVideoTrack(movie: Buffer): boolean {
	for (const track of childBoxes(movie, "trak"))
		for (const media of childBoxes(track, "mdia"))
			for (const handler of childBoxes(media, "hdlr"))
				if (handler.toString("latin1", 8, 12) === "vide") return true;
	return false;
}

function videoProblems(bytes: Uint8Array) {
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const invalid = [`${videoFile} is not a complete MP4 video.`];
	let hasVideo = false;
	let hasData = false;
	for (let at = 0; at < view.length; ) {
		const size = at + 8 <= view.length ? view.readUInt32BE(at) : 0;
		if (size < 8 || at + size > view.length) return invalid;
		const kind = view.toString("latin1", at + 4, at + 8);
		if ((at === 0) !== (kind === "ftyp") || (kind === "ftyp" && size < 16))
			return invalid;
		if (
			!videoBoxes.has(kind) ||
			(kind === "free" && size > 8) ||
			(kind === "moov" &&
				/udta|meta|uuid/u.test(
					view
						.toString("latin1", at, at + size)
						.replace(emptyVideoMetadata, ""),
				))
		)
			return [
				`${videoFile} holds extra data, such as author, device or location details. Save it without metadata.`,
			];
		if (kind === "moov") {
			if (hasVideo || !hasVideoTrack(view.subarray(at + 8, at + size)))
				return invalid;
			hasVideo = true;
		}
		if (kind === "mdat" && size > 8) hasData = true;
		at += size;
	}
	return hasVideo && hasData ? [] : invalid;
}

function timeProblems(recording: ParsedFirstUseRecording, now: number) {
	const { cuts, durationMs, review, steps, walkthrough } = recording;
	const started = Date.parse(recording.startedAt);
	const ended = Date.parse(recording.endedAt);
	const retest = Date.parse(recording.retestOn);
	const days = [recording.retestOn, review.date];
	if (walkthrough) days.push(walkthrough.date);
	if (
		!(started < ended) ||
		!days.every(isDay) ||
		[recording.startedAt, recording.endedAt].some(
			(time) => !isDay(time.slice(0, 10)),
		)
	)
		return ["A date does not exist, or the run ends before it starts."];
	const found: string[] = [];
	if (retest <= ended || retest > ended + LIVE_RUN_WINDOW_MS)
		found.push("The retest date must fall within 30 days after the run.");
	if (review.date < dayOf(ended))
		found.push("The review is older than the run.");
	if (ended > now || Date.parse(review.date) > now)
		found.push("The run or its review is dated in the future.");
	if (
		walkthrough &&
		(walkthrough.guideVersion !== recording.guideVersion ||
			walkthrough.date < dayOf(ended) ||
			walkthrough.date > review.date)
	)
		found.push(
			"The second person must follow the recorded guide version, between the run and its review.",
		);
	const removed = cuts.reduce((sum, cut) => sum + cut.removedMs, 0);
	if (Math.abs(ended - started - durationMs - removed) > 2 * secondMs)
		found.push(
			"The video and its marked cuts do not add up to the real elapsed time.",
		);
	if (
		cuts.some(
			({ atMs }, index) =>
				atMs > durationMs || atMs <= (cuts[index - 1]?.atMs ?? -1),
		)
	)
		found.push("The cuts are out of order or outside the video.");
	if (
		steps.length !== firstUseSteps.length ||
		steps.some(({ id }, index) => id !== firstUseSteps[index])
	)
		found.push(`The steps must be ${firstUseSteps.join(", ")}, in that order.`);
	if (
		steps[0].startsAtMs !== 0 ||
		steps.some(
			({ startsAtMs }, index) =>
				startsAtMs >= durationMs ||
				startsAtMs <= (steps[index - 1]?.startsAtMs ?? -1),
		)
	)
		found.push("The steps must start at zero and follow each other.");
	return found;
}

function fileProblems(
	{ review }: ParsedFirstUseRecording,
	files: RecordingFiles,
) {
	const found = [...files.keys()]
		.filter((name) => name !== recordingFile && !mediaFiles.includes(name))
		.map((name) => `${name} does not belong to a recording.`);
	for (const name of mediaFiles) {
		const bytes = files.get(name);
		if (!bytes) {
			found.push(`${name} is missing.`);
			continue;
		}
		const digest = digestOf(bytes);
		const reviewed = review.files.filter((file) => file.name === name);
		if (reviewed.length !== 1 || reviewed[0]?.digest !== digest)
			found.push(`The review does not cover this ${name}: ${digest}`);
		if (name === videoFile) found.push(...videoProblems(bytes));
		else if (name !== captionsFile) found.push(...imageProblems(name, bytes));
	}
	return found;
}

function parse(text: string) {
	try {
		return { recording: parseFirstUseRecording(JSON.parse(text)) };
	} catch (error) {
		return {
			problem:
				error instanceof CueConstraintError
					? `${recordingFile} does not match the recording format. ${error.message}`
					: `${recordingFile} is not valid JSON.`,
		};
	}
}

function recordDigest(text: string) {
	const { review: _review, ...record } = JSON.parse(text);
	return digestOf(Buffer.from(JSON.stringify(record)));
}

export function checkFirstUse(
	files: RecordingFiles,
	now = Date.now(),
): FirstUseCheck {
	const text = utf8(files.get(recordingFile));
	const captions = utf8(files.get(captionsFile));
	const { recording, problem } = parse(text);
	if (!recording) return { problems: [problem] };
	const digest = recordDigest(text);
	const [first, ...rest] = [
		...(recording.review.record === digest
			? []
			: [`The review does not cover this ${recordingFile}: ${digest}`]),
		...timeProblems(recording, now),
		...fileProblems(recording, files),
		...(files.has(captionsFile) ? captionProblems(recording, captions) : []),
		...textProblems(captionsFile, captions),
		...recordingText(recording).flatMap(([at, line]) => textProblems(at, line)),
	];
	return first ? { problems: [first, ...rest] } : { recording, problems: [] };
}

function recordingText({ cuts, steps, walkthrough }: ParsedFirstUseRecording) {
	return [
		...cuts.map(({ reason }) => ["The reason for a cut", reason]),
		...steps.flatMap(({ id, imageAlt, transcript }) => [
			[`The image description for ${id}`, imageAlt],
			[`The transcript for ${id}`, transcript],
		]),
		...(walkthrough?.extraSetup ?? []).map((line) => ["Extra setup", line]),
	] as [string, string][];
}

export type GuideTarget = {
	readonly guideVersion: number;
	readonly nodRevision: string;
	readonly bundle: string | undefined;
};

export function coversGuide(
	recording: ParsedFirstUseRecording,
	{ guideVersion, nodRevision, bundle }: GuideTarget,
) {
	return (
		recording.guideVersion === guideVersion &&
		recording.nodRevision === nodRevision &&
		recording.bundle === bundle
	);
}
