import { expect, it } from "vitest";
import { DockerFailed, localContainer } from "../developer/container.js";

const name = "hobo-test";

function fixture(owner: string, existing: string) {
	const writes: string[][] = [];
	let volume = true;
	const docker = async (...args: readonly string[]) => {
		const filtered = args.includes(`label=hobo.example=${name}`);
		if (args[0] === "volume" && args[1] === "ls") {
			if (!volume || (filtered && owner !== name)) return [];
			return [args.includes("--format") ? `${name}\t${owner}` : name];
		}
		if (args[0] === "ps") {
			if (!existing) return [];
			return [
				args.includes("--format") ? `${existing}\t123abc\t${name}` : "123abc",
			];
		}
		writes.push([...args]);
		if (args[0] === "volume" && args[1] === "rm") volume = false;
		return ["123abc"];
	};
	const container = localContainer(
		{
			image: () => "store",
			port: 123,
			dataPath: "/data",
			env: [],
			command: [],
			url: String,
		},
		{ name, port: 456 },
		docker,
	);
	return { container, writes };
}

it("refuses a same-name volume belonging to another application", async () => {
	const { container, writes } = fixture("another", "");
	await expect(container.start()).rejects.toBeInstanceOf(DockerFailed);
	await expect(container.remove()).rejects.toBeInstanceOf(DockerFailed);
	expect(writes).toEqual([]);
});

it("never uses a renamed container as proof of ownership of its old name", async () => {
	const { container, writes } = fixture(name, "renamed");
	await container.stop();
	await container.removeContainer();
	expect(writes).toEqual([]);
});

it("starts, stops and removes the ID that matched both the name and label", async () => {
	const { container, writes } = fixture(name, name);
	await container.start();
	await container.stop();
	await container.remove();
	expect(writes).toEqual([
		["start", "123abc"],
		["stop", "123abc"],
		["rm", "--force", "123abc"],
		["volume", "rm", name],
	]);
});
