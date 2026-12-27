import { expect, it } from "vitest";
import type { FirstUseRecording } from "../../_generated/cue/data_models/types.js";
import {
	captionsFile,
	checkFirstUse,
	coversGuide,
	digestOf,
	firstUseSteps,
	recordingFile,
	stepImage,
	videoFile,
} from "./first-use-recording.js";

type Files = Map<string, Uint8Array>;
type Draft = {
	-readonly [Key in keyof FirstUseRecording]: FirstUseRecording[Key];
};

const box = (kind: string, body = "") => {
	const bytes = Buffer.from(`0000${kind}${body}`, "latin1");
	bytes.writeUInt32BE(bytes.length);
	return bytes;
};
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg==",
	"base64",
);
const video = Buffer.from(
	`AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAABxtZGF0AAAA
EGWIhAAV//73ye/Apuvb34EAAALwbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAA
H0AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAj90cmFrAAAAXHRraGQAAAAD
AAAAAAAAAAAAAAABAAAAAAAAH0AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAA
AAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAA
AAEAAB9AAAAAAAABAAAAAAG3bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAACAABV
xAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAAB
Ym1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAA
AAx1cmwgAAAAAQAAASJzdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEA
AAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAA
AAAAAAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAgAAAD
AAg8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAAU
AAAAAAAAABhzdHRzAAAAAAAAAAEAAAABAAIAAAAAABxzdHNjAAAAAAAAAAEAAAABAAAA
AQAAAAEAAAAUc3RzegAAAAAAAAAUAAAAAQAAABRzdGNvAAAAAAAAAAEAAAAwAAAAPXVk
dGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAI
aWxzdA==`,
	"base64",
);
const cue = (index: number, text: string) =>
	`00:0${index}.000 --> 00:0${index}.900\n${text}`;
const captions = (text = "Made-up errands.") =>
	Buffer.from(
		["WEBVTT", ...firstUseSteps.map((_, index) => cue(index, text))].join(
			"\n\n",
		),
	);

function published(
	change: (draft: Draft) => void = () => {},
	replace: Readonly<Record<string, Uint8Array | undefined>> = {},
): Files {
	const files: Files = new Map([
		[videoFile, video],
		[captionsFile, captions()],
		...firstUseSteps.map((id) => [stepImage(id), png] as const),
	]);
	for (const [name, bytes] of Object.entries(replace))
		if (bytes) files.set(name, bytes);
		else files.delete(name);
	const draft: Draft = {
		schemaVersion: "hobo.first-use-recording/v1",
		execution: "live",
		guideVersion: 1,
		bundle: `sha256:${"a".repeat(64)}`,
		hoboRevision: "b".repeat(40),
		nodRevision: "c".repeat(40),
		startedAt: "2026-12-20T10:00:00Z",
		endedAt: "2026-12-20T10:10:08Z",
		retestOn: "2027-01-10",
		durationMs: 8000,
		cuts: [
			{ atMs: 3500, removedMs: 600_000, reason: "Waiting for the server" },
		],
		steps: firstUseSteps.map((id, index) => ({
			id,
			startsAtMs: index * 1000,
			imageAlt: `The page at ${id}`,
			transcript: "The owner reads the page.",
		})) as Draft["steps"],
		review: {
			date: "2026-12-21",
			frames: "clear",
			audio: "clear",
			captions: "clear",
			addresses: "clear",
			record: "",
			files: [...files].map(([name, bytes]) => ({
				name,
				digest: digestOf(bytes),
			})),
		},
	};
	change(draft);
	const { review, ...record } = draft;
	if (review.record === "")
		draft.review = {
			...review,
			record: digestOf(Buffer.from(JSON.stringify(record))),
		};
	return files.set(recordingFile, Buffer.from(JSON.stringify(draft)));
}

const now = Date.parse("2026-12-26");
const problems = (files: Files) =>
	checkFirstUse(files, now).problems.join("\n");
const saying = (transcript: string) => (draft: Draft) => {
	draft.steps = [{ ...draft.steps[0], transcript }, ...draft.steps.slice(1)];
};

it("accepts a complete reviewed recording with its cut marked", () => {
	expect(problems(published())).toBe("");
});

it.each(["NOTE", "NOTE waiting", "STYLE", "REGION", "one\ntwo"])(
	"ignores timestamps in a WebVTT block headed %s",
	(header) => {
		const comments = captions()
			.toString()
			.replaceAll("\n\n", `\n\n${header}\n`);
		expect(
			problems(published(undefined, { [captionsFile]: Buffer.from(comments) })),
		).toContain("example has no caption");
	},
);

it("accepts a caption with an identifier and positioning after a note", () => {
	const named = captions()
		.toString()
		.replace(
			cue(0, "Made-up errands."),
			"NOTE intro\n\nfirst\n00:00.000 --> 00:00.900 align:start\nExample.",
		);
	expect(
		problems(published(undefined, { [captionsFile]: Buffer.from(named) })),
	).toBe("");
});

it.each<[string, Files, string]>([
	[
		"captions",
		published(undefined, { [captionsFile]: undefined }),
		"captions.vtt is missing",
	],
	[
		"a step image",
		published(undefined, { "step-price.png": undefined }),
		"step-price.png is missing",
	],
	["a transcript", published(saying("")), "transcript"],
	[
		"a tested revision",
		published((draft) => {
			draft.hoboRevision = "main";
		}),
		"hoboRevision",
	],
	[
		"a retest date",
		published((draft) => {
			draft.retestOn = "";
		}),
		"retestOn",
	],
	[
		"a review of the audio",
		published((draft) => {
			draft.review = { ...draft.review, audio: "" as "clear" };
		}),
		"audio",
	],
	[
		"a live run",
		published((draft) => {
			draft.execution = "local" as "live";
		}),
		"execution",
	],
	[
		"a caption for each step",
		published(undefined, {
			[captionsFile]: Buffer.from(`WEBVTT\n\n${cue(0, "Hello")}`),
		}),
		"removal has no caption",
	],
])("refuses a recording without %s", (_missing, files, message) => {
	expect(problems(files)).toContain(message);
});

it("refuses a cut that is not marked", () => {
	expect(
		problems(
			published((draft) => {
				draft.cuts = [];
			}),
		),
	).toContain("do not add up to the real elapsed time");
});

it("refuses a retest date more than 30 days after the run", () => {
	expect(
		problems(
			published((draft) => {
				draft.retestOn = "2027-01-20";
			}),
		),
	).toContain("within 30 days");
});

it("refuses a file that changed after the review", () => {
	const files = published();
	files.set(captionsFile, captions("Changed."));
	expect(problems(files)).toContain(
		"The review does not cover this captions.vtt",
	);
});

it.each([
	["a credential", `password=${"x1".repeat(8)}`, "credential"],
	["an email address", "Signed in as owner@example.com", "email address"],
	["a phone number", "Call +1 (415) 555-0100", "phone number"],
	["a server address", "Open 10.0.0.5.", "IP address"],
	["an IPv6 address", "Open 2001:db8::1 now", "IP address"],
	["a private host", "Open nod.sam.example/chat now", "plain public"],
	[
		"an address with a fragment",
		"https://github.com/Hobo-Labs/HoBo#sign-in=abc",
		"plain public",
	],
	["a home folder", "/home/sam/HoBo", "home folder"],
	["a private address", "Open https://nod.sam.example/chat", "plain public"],
	[
		"an address with a query",
		"https://github.com/Hobo-Labs/HoBo?code=1",
		"plain public",
	],
])(
	"refuses %s in the transcript and in the captions",
	(_detail, text, message) => {
		expect(problems(published(saying(text)))).toContain(message);
		expect(
			problems(published(undefined, { [captionsFile]: captions(text) })),
		).toContain(message);
	},
);

it("accepts dates, times, prices and public addresses in the text", () => {
	expect(
		problems(
			published(
				saying(
					"On 2026-12-20 at 10:15:30 the limit was USD 5.00 for 24 hours. See https://github.com/Hobo-Labs/HoBo and RESTORE.md.",
				),
			),
		),
	).toBe("");
});

const corrupt = Buffer.from(png);
corrupt.writeUInt32BE(0, 29);
it.each([
	["only its signature", png.subarray(0, 8)],
	["a truncated chunk", png.subarray(0, -2)],
	["a corrupt header", corrupt],
	["no image data", Buffer.concat([png.subarray(0, 33), png.subarray(-12)])],
	["trailing bytes", Buffer.concat([png, Buffer.from("x")])],
])("refuses a PNG with %s", (_detail, bytes) => {
	expect(problems(published(undefined, { "step-price.png": bytes }))).toContain(
		"not a complete PNG",
	);
});

it("refuses an image that carries author details", () => {
	const tagged = Buffer.concat([
		png.subarray(0, -12),
		Buffer.from("0000000a74455874417574686f720053616df6f6c484", "hex"),
		png.subarray(-12),
	]);
	expect(
		problems(published(undefined, { "step-price.png": tagged })),
	).toContain("extra data (tEXt)");
});

it("covers only the guide, Nod revision and bundle it was made with", () => {
	const { recording } = checkFirstUse(published(), now) as Extract<
		ReturnType<typeof checkFirstUse>,
		{ recording: unknown }
	>;
	const { bundle, nodRevision } = recording;
	const target = { guideVersion: 1, nodRevision, bundle };
	expect(coversGuide(recording, target)).toBe(true);
	expect(coversGuide(recording, { ...target, guideVersion: 2 })).toBe(false);
	expect(coversGuide(recording, { ...target, nodRevision: "" })).toBe(false);
	expect(coversGuide(recording, { ...target, bundle: undefined })).toBe(false);
});

const fileType = video.subarray(0, video.readUInt32BE(0));
const movie = video.subarray(video.indexOf("moov") - 4);
const audioTrack = Buffer.from(video);
audioTrack.write("soun", audioTrack.indexOf("vide"));
const located = Buffer.from(video);
located.write("\u00A9xyz+52.1+4.3/", located.indexOf("mdir"), "latin1");

it.each([
	["only empty boxes", Buffer.concat([box("ftyp"), box("moov")])],
	["no media data", Buffer.concat([fileType, movie])],
	["an empty media box", Buffer.concat([fileType, box("mdat"), movie])],
	["no video track", audioTrack],
])("refuses an MP4 with %s", (_detail, bytes) => {
	expect(problems(published(undefined, { [videoFile]: bytes }))).toContain(
		"not a complete MP4",
	);
});

it.each([
	["location in the movie box", located],
	["a separate XMP box", Buffer.concat([video, box("uuid", "GPSLatitude")])],
	["text in unused space", Buffer.concat([video, box("free", "Sam")])],
])("refuses a video with %s", (_detail, bytes) => {
	expect(problems(published(undefined, { [videoFile]: bytes }))).toContain(
		"Save it without metadata",
	);
});

it("accepts the empty metadata box that ffmpeg leaves behind", () => {
	const empty = Buffer.from(
		"0000003d75647461000000356d657461000000000000002168646c7200000000000000006d6469726170706c00000000000000000000000008696c7374",
		"hex",
	);
	expect(video.includes(empty)).toBe(true);
	expect(problems(published())).toBe("");
});

it("refuses text that changed after the review", () => {
	const files = published();
	const draft = JSON.parse(
		Buffer.from(files.get(recordingFile) ?? "").toString(),
	);
	draft.steps[0].transcript = "Nobody reviewed this.";
	files.set(recordingFile, Buffer.from(JSON.stringify(draft)));
	expect(problems(files)).toContain("does not cover this recording.json");
});

it("accepts a second person only between the run and its review", () => {
	const walkthrough = (date: string, guideVersion = 1) =>
		problems(
			published((draft) => {
				draft.walkthrough = {
					date,
					guideVersion,
					freshAccount: true,
					finished: true,
					actions: 40,
					elapsedMs: 3_600_000,
					errors: 1,
					terminalCommands: 22,
					configurationEdits: 0,
					extraSetup: [],
				};
			}),
		);
	expect(walkthrough("2026-12-21")).toBe("");
	expect(walkthrough("2020-01-01")).toContain("second person");
	expect(walkthrough("2099-01-01")).toContain("second person");
	expect(walkthrough("2026-12-21", 2)).toContain("second person");
});

it("refuses a review dated in the future", () => {
	expect(
		problems(
			published((draft) => {
				draft.review = { ...draft.review, date: "2099-01-01" };
			}),
		),
	).toContain("in the future");
});
