import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "@hobo/model-check";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "PolicyDelivery.tla"), "utf8");
const config = readFileSync(join(root, "PolicyDelivery.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-policy-delivery-model-"));
const check = createModelCheck(scratch, "PolicyDelivery");

const weakened = [
	{
		name: "UnstagedCommit",
		from: String.raw`staged' = staged \cup {committed + 1}`,
		to: "staged' = staged",
		breaks: "DeliveredIsEnforced",
	},
	{
		name: "DropFailed",
		from: "  /\\ staged' = staged\n",
		to: "  /\\ staged' = staged \\ {running}\n",
		breaks: "DeliveredIsEnforced",
	},
	{
		name: "StatusIgnoresEarlierRows",
		from: String.raw`\E row \in staged : row <= version`,
		to: String.raw`\E row \in staged : row < version`,
		breaks: "DeliveredIsEnforced",
	},
	{
		name: "OvertakeFailed",
		from: "  /\\ lane' = lane\n",
		to: "  /\\ lane' = Append(Tail(lane), running)\n",
		breaks: "LaterCommitWins",
	},
	{
		name: "UnorderedBoot",
		from: "row <= other",
		to: "row >= other",
		breaks: "LaterCommitWins",
	},
	{
		name: "RetryOnlyOnBoot",
		from: "  /\\ lane' = lane\n",
		to: "  /\\ lane' = Tail(lane)\n",
		breaks: "StagedRowsHaveALane",
	},
	{
		name: "BootForgetsRows",
		from: "lane' = Rows(staged)",
		to: "lane' = <<>>",
		breaks: "StagedRowsHaveALane",
	},
] as const;

try {
	check("PolicyDelivery", model, config);
	for (const witness of ["CommitWaitsForDelivery", "NoRepeat"])
		check(
			`PolicyDelivery${witness}`,
			model,
			`${config}INVARIANT ${witness}\n`,
			witness,
		);
	for (const { name, from, to, breaks } of weakened) {
		if (model.split(from).length !== 2)
			throw new Error(`model mutation target changed: ${name}`);
		const only = config
			.split("\n")
			.filter(
				(line) =>
					!/^(?:INVARIANT|PROPERTY)/u.test(line) || line.endsWith(` ${breaks}`),
			)
			.join("\n");
		check(
			`PolicyDelivery${name}`,
			model.replace(from, () => to),
			only,
			breaks,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
