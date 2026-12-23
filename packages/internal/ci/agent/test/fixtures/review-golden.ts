const revision = {
	repository: "example/golden",
	number: 7,
	baseSha: "a".repeat(40),
	headSha: "b".repeat(40),
	complete: true,
};

const defect = "if (offset > items.length) return items[offset];";

export const seeded = {
	evidence: "offset > items.length",
	category: "correctness",
	severity: "high",
	confidence: 95,
	observed: "The guard admits only offsets past the end",
	expected: "Admit offsets below the length",
	impact: "Every valid lookup returns nothing",
	fix: "Compare offset < items.length",
} as const;

const client = {
	path: "src/_generated/client.ts",
	lines: Array.from({ length: 1500 }, (_, index) => ({
		line: index + 1,
		text:
			index === 499
				? defect
				: `export const field${index} = "${"x".repeat(150)}";`,
	})),
};

const sourceFile = (index: number, last: string) => ({
	path: `src/module-${index}.ts`,
	lines: Array.from({ length: 20 }, (_, position) => ({
		line: index + position + 1,
		text:
			position === 19
				? last
				: `export const value${position} = read(${index});`,
	})),
});

const guard = "if (offset < items.length) return items[offset];";

export const golden = {
	generatedOnly: {
		change: { ...revision, files: [client] },
		generated: new Set([client.path]),
	},
	generatedWithDefect: {
		change: { ...revision, files: [client, sourceFile(1, defect)] },
		generated: new Set([client.path]),
		location: { path: "src/module-1.ts", line: 21 },
	},
	largeWithDefect: {
		change: {
			...revision,
			files: Array.from({ length: 80 }, (_, index) =>
				sourceFile(index, index === 61 ? defect : guard),
			),
		},
		generated: new Set<string>(),
		location: { path: "src/module-61.ts", line: 81 },
	},
};
