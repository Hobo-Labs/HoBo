import { randomInt } from "node:crypto";

const errandPool = [
	{ name: "bread", task: "buy bread", mention: /\bbread\b/i },
	{ name: "book", task: "collect a book", mention: /\bbooks?\b/i },
	{ name: "forms", task: "mail forms", mention: /\bforms?\b/i },
	{ name: "keys", task: "copy keys", mention: /\bkeys?\b/i },
	{ name: "lamp", task: "return a lamp", mention: /\blamps?\b/i },
	{ name: "pears", task: "pick up pears", mention: /\bpears?\b/i },
	{ name: "shoes", task: "repair shoes", mention: /\bshoes?\b/i },
] as const;

type Errand = (typeof errandPool)[number] & { hour: number };

export interface Expectation {
	label: string;
	labeled: Errand["name"];
	errands: readonly Errand[];
}

export interface Challenge {
	firstPrompt: string;
	followUpPrompt: string;
	original: Expectation;
	revised: Expectation;
}

const clock = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

const byDeadline = (errands: readonly Errand[]) =>
	[...errands].sort((a, b) => a.hour - b.hour);

export function createChallenge(
	pick: (exclusiveMax: number) => number = randomInt,
): Challenge {
	const pool = [...errandPool];
	const draw = () => {
		const [errand] = pool.splice(pick(pool.length), 1);
		if (!errand) throw new RangeError("Errand pick is out of range");
		return errand;
	};
	const middle = { ...draw(), hour: 11 + pick(2) };
	const latest = { ...draw(), hour: 14 + pick(3) };
	const earliest = { ...draw(), hour: 9 + pick(2) };
	const errands = pick(2)
		? [latest, earliest, middle]
		: [middle, latest, earliest];
	const labeled = pick(2) ? earliest : middle;
	const label = `SAGE-${100_000 + pick(900_000)}`;
	const moved = { ...latest, hour: 7 + pick(2) };
	return {
		firstPrompt: [
			"Please sort my three errands by deadline, earliest first.",
			...errands.map(
				({ name, task, hour }) =>
					`${clock(hour)} — ${task}${name === labeled.name ? ` ${label}` : ""}`,
			),
			"Keep each time and the label exactly. Only output three lines. No introduction or explanation.",
		].join("\n"),
		followUpPrompt: `Change ${moved.name} to ${clock(moved.hour)}. Please show just the updated list, earliest first.`,
		original: { label, labeled: labeled.name, errands },
		revised: {
			label,
			labeled: labeled.name,
			errands: errands.map((errand) => (errand === latest ? moved : errand)),
		},
	};
}

function statedHours(line: string) {
	return [
		...line.matchAll(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b\s*([ap]\.?m\.?)?/gi),
	].map(([, hour, minute, meridiem]) => {
		if (Number(minute) !== 0) return -1;
		if (!meridiem) return Number(hour);
		return (
			(Number(hour) % 12) + (meridiem.toLowerCase().startsWith("p") ? 12 : 0)
		);
	});
}

export function gradeReply(
	text: string,
	{ label, labeled, errands }: Expectation,
) {
	const visible = text.normalize("NFKC").replaceAll(/[*_`]/g, "");
	const lines = visible
		.split(/\n|;/)
		.filter((line) => line.trim())
		.map((line) => ({
			names: errandPool
				.filter(({ mention }) => mention.test(line))
				.map(({ name }) => name),
			hours: statedHours(line),
			carriesLabel: line.split(/[^A-Za-z0-9-]+/).includes(label),
		}));
	const labels = visible.match(/\bSAGE-[A-Z0-9-]+/gi) ?? [];
	const expected = byDeadline(errands);
	return {
		errands: errands.every(({ name }) =>
			lines.some(({ names }) => names.includes(name)),
		),
		label:
			labels.length === 1 &&
			lines.some(
				({ names, carriesLabel }) => carriesLabel && names.includes(labeled),
			),
		deadlines: errands.every(({ name, hour }) =>
			lines.some(
				({ names, hours }) =>
					names.includes(name) && hours.length === 1 && hours[0] === hour,
			),
		),
		order:
			lines.length === expected.length &&
			lines.every(
				({ names }, index) =>
					names.length === 1 && names[0] === expected[index]?.name,
			),
	};
}

export type ReplyChecks = ReturnType<typeof gradeReply>;
