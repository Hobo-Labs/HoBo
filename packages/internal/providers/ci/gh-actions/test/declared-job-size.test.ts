import { expect, it } from "vitest";
import { DeclaredJobSize } from "../src/declared-job-size.js";

it("reads the CPU size a repository's default branch declares, and remembers it", async () => {
	let nowMs = 0;
	let answer = () =>
		Response.json({
			encoding: "base64",
			content: Buffer.from(
				JSON.stringify({
					runnerOrder: { steps: [{ key: "github" }], autoSizeVcpus: 8 },
				}),
			).toString("base64"),
		});
	const asked: string[] = [];
	const size = new DeclaredJobSize(
		{
			request: async (_installation, path) => {
				asked.push(path);
				return answer();
			},
		},
		() => nowMs,
	);
	const job = { installationId: 10, repository: "org/repo" };
	expect(await size.vcpus(job)).toBe(8);
	expect(await size.vcpus(job)).toBe(8);
	expect(asked).toEqual(["/repos/org/repo/contents/.hobo/ci.json"]);
	nowMs = 5 * 60_000;
	answer = () => new Response(null, { status: 500 });
	expect(await size.vcpus(job)).toBe(8);
	nowMs += 11_000;
	answer = () => new Response(null, { status: 404 });
	expect(await size.vcpus(job)).toBe(0);
});
