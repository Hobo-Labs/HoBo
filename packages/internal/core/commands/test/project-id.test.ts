import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	expectTypeOf,
	it,
} from "vitest";
import {
	deploymentIdFor,
	type ParsedProjectId,
	PROJECT_FILE,
	readProjectId,
	saveProjectId,
} from "../src/index.js";

let root: string;

beforeAll(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "hobo-project-id-")));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function project(...segments: string[]): string {
	const directory = path.join(root, ...segments);
	mkdirSync(directory, { recursive: true });
	return directory;
}

describe("a project's id", () => {
	it("differs between two projects with the same folder name", () => {
		const first = project("alice", "shop");
		const second = project("bob", "shop");
		expect(deploymentIdFor(first)).not.toBe(deploymentIdFor(second));
		expect(saveProjectId(first)).not.toBe(saveProjectId(second));
	});

	it("stays the same when the folder is saved again, moved, renamed or cloned", () => {
		const before = project("work", "api");
		const id = saveProjectId(before);
		expect(saveProjectId(before)).toBe(id);
		const after = path.join(project("elsewhere"), "renamed");
		renameSync(before, after);
		expect(deploymentIdFor(after)).toBe(id);
		const clone = path.join(root, "clone");
		cpSync(after, clone, { recursive: true });
		expect(deploymentIdFor(clone)).toBe(id);
	});

	it("holds nothing taken from the folder or the machine", () => {
		const directory = project("private-name");
		saveProjectId(directory);
		expect(
			JSON.parse(readFileSync(path.join(directory, PROJECT_FILE), "utf8")),
		).toEqual({ projectId: expect.stringMatching(/^project-[0-9a-f]{32}$/u) });
	});

	it("reads without saving one", () => {
		const directory = project("unsaved");
		expect(deploymentIdFor(directory)).toMatch(/^unsaved-/u);
		expect(readProjectId(directory)).toBeUndefined();
	});

	it.each(["", "{}", '{"projectId":"shop"}', "not json"])(
		"refuses a damaged file (%j) and keeps it",
		(text) => {
			const directory = project("damaged");
			mkdirSync(path.dirname(path.join(directory, PROJECT_FILE)), {
				recursive: true,
			});
			writeFileSync(path.join(directory, PROJECT_FILE), text);
			expect(() => saveProjectId(directory)).toThrow(
				expect.objectContaining({ code: "HOBO_PROJECT_FILE_INVALID" }),
			);
			expect(readFileSync(path.join(directory, PROJECT_FILE), "utf8")).toBe(
				text,
			);
		},
	);

	it("is not a type a folder name can take", () => {
		expectTypeOf<string>().not.toExtend<ParsedProjectId>();
	});
});
