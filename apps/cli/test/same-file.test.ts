import { expect, it } from "vitest";
import { sameFile } from "../src/same-file.js";

it("recognises a file opened on Windows, where one lookup may report a longer volume serial", () => {
	const opened = { dev: 0x9abcdef0n, ino: 2n ** 60n };
	const listed = { ...opened, dev: 0x123456789abcdef0n };
	expect(sameFile(listed, opened, "win32")).toBe(true);
	expect(sameFile({ ...listed, dev: 1n }, opened, "win32")).toBe(false);
	expect(sameFile(listed, opened, "linux")).toBe(false);
	expect(sameFile({ ...opened, ino: opened.ino + 1n }, opened)).toBe(false);
});
