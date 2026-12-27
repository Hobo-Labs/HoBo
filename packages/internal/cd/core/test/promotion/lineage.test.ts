import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { SetOrigin, SetRecordSchema } from "../../src/_generated/cd_pb.js";
import { followersOf, setAt } from "../../src/promotion/lineage.js";

const SECOND = 1_000;

function sets(...rows: readonly string[]) {
	return rows.map((row, index) => {
		const [setId = "", buildId = "", restored] = row.split(" ");
		return create(SetRecordSchema, {
			setId,
			buildId,
			planHash: "plan",
			predecessorSetId: rows[index - 1]?.split(" ")[0] ?? "",
			origin: restored ? SetOrigin.ROLLBACK : SetOrigin.PROMOTION,
			createdAt: new Date(index * SECOND).toISOString(),
		});
	});
}

function reading(
	rows: readonly string[],
	since: string,
	carriers: readonly string[] = [],
	copies: Readonly<Record<string, string>> = {},
) {
	const { surely, maybe } = followersOf(
		sets(...rows),
		since,
		new Set(carriers),
		new Map(Object.entries(copies)),
	);
	return (setId: string) =>
		surely(setId) ? "follows" : maybe(setId) ? "might" : "precedes";
}

it("finds the Set that was current at an instant", () => {
	const history = sets("a1 a", "b1 b", "c1 c");
	expect(setAt(history, "a1", SECOND)).toBe("b1");
	expect(setAt(history, "a1", 2 * SECOND - 1)).toBe("b1");
	expect(setAt(history, "a1", 9 * SECOND)).toBe("c1");
});

it("never places a contract before the Set that ran it when clocks disagree", () => {
	expect(setAt(sets("a1 a", "b1 b", "c1 c"), "b1", 0)).toBe("b1");
});

describe("a Set and a migration", () => {
	it("follows when it was current, was promoted later or carries the migration", () => {
		const read = reading(["a1 a", "b1 b", "a2 a", "b2 b", "c1 c"], "b2", [
			"b1",
			"b2",
		]);
		expect(["a1", "b1", "a2", "b2", "c1"].map(read)).toEqual([
			"precedes",
			"follows",
			"precedes",
			"follows",
			"follows",
		]);
	});

	it("precedes when it was promoted on a restored Set that precedes", () => {
		const read = reading(["a1 a", "b1 b", "r1 a restored", "c1 c"], "b1", [], {
			r1: "a1",
		});
		expect(read("r1")).toBe("precedes");
		expect(read("c1")).toBe("precedes");
	});
});

describe("a restored Set whose journal does not name the Set it copied", () => {
	const history = ["a1 a", "b1 b", "a2 a", "c1 c", "r1 a restored"];

	it("only might follow when one of its equals follows", () => {
		expect(reading(history, "b1")("r1")).toBe("might");
	});

	it("follows when all of its equals follow", () => {
		expect(reading(history, "a1")("r1")).toBe("follows");
	});

	it("precedes when none of its equals follows", () => {
		expect(reading(history, "c1")("r1")).toBe("precedes");
	});

	it("might follow when only an older equal follows", () => {
		const read = reading(
			["a1 a", "b1 b", "x1 x", "r1 a restored", "x2 x", "r2 x restored"],
			"b1",
			[],
			{ r1: "a1" },
		);
		expect(read("r2")).toBe("might");
	});

	it("only might follow when it has no equal", () => {
		expect(reading(["a1 a", "x1 x restored"], "a1")("x1")).toBe("might");
	});

	it("takes the named Set over its equals", () => {
		expect(reading(history, "b1", [], { r1: "a2" })("r1")).toBe("follows");
	});
});
