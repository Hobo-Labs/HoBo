import { expect, it } from "vitest";
import { createRegistryTransport } from "../../src/sources/index.js";

const url = "https://releases.example.org:5443/team/app.git/git-upload-pack";
const read = {
	method: "GET" as const,
	url,
	headers: {},
	timeoutMs: 3000,
	maxResponseBytes: 3,
};
const write = {
	...read,
	method: "POST" as const,
	body: "\x01\xff",
	headers: { "content-type": "application/x-git-upload-pack-request" },
};
it("pins Git negotiation and ranged reads to approved addresses, refusing a rebound host and any redirect", async () => {
	const addresses = ["93.184.216.34"];
	let calls = 0;
	const { http, readTarball } = createRegistryTransport({
		authorize: async (endpoint) => endpoint.href === url,
		encoding: "latin1",
		transport: {
			async resolve() {
				return addresses;
			},
			async uploadPack(input) {
				calls++;
				expect(input.url).toBe(url);
				expect(input.address).toBe(addresses[0]);
				expect([...input.body]).toEqual([1, 255]);
				return new Response(Uint8Array.of(0, 128, 255));
			},
			async get() {
				calls++;
				if (calls === 2)
					return new Response(Uint8Array.of(252), { status: 206 });
				if (calls === 3) return new Response(Uint8Array.of(1, 2, 3, 4));
				return Response.redirect("https://outside.example.org/");
			},
		},
	});
	expect((await http(write)).body).toBe("\0\x80\xff");
	expect(await http(read)).toMatchObject({ status: 206, body: "\xfc" });
	await expect(http(read)).rejects.toThrow("refused");
	await expect(readTarball(read, new AbortController().signal)).rejects.toThrow(
		"refused",
	);
	await expect(
		http({ ...read, url: "https://other.example.org/" }),
	).rejects.toThrow("refused");
	addresses.push("169.254.169.254");
	await expect(http(write)).rejects.toThrow("refused");
	await expect(http(read)).rejects.toThrow("refused");
	expect(calls).toBe(4);
});
