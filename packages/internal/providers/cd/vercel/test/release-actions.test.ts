import { expect, it } from "vitest";
import { z } from "zod";
import { REVIEW_PATH } from "../src/index.js";
import { csrf, openOperatorWorld, revision } from "./operator-world.js";

const wire = z.object({
	csrf: z.string(),
	choices: z.array(
		z.object({
			request: z.looseObject({
				verb: z.string(),
				app: z.string(),
				idempotencyKey: z.string().optional(),
			}),
			selection: z.object({
				members: z.array(z.object({ revision: z.string() })),
				currency: z.string(),
				targets: z.array(z.object({ recovery: z.string() })),
			}),
		}),
	),
});
const response = z.object({
	reason: z.string(),
	operationId: z.string().optional(),
});
it("keeps confirmation attached to the operator, reviewed revision and durable key across rejection, replay and recovery", async () => {
	const world = await openOperatorWorld();
	try {
		const { origin, ids, control, writes } = world;
		const url = origin + REVIEW_PATH;
		const cookie = "actor=proposer";
		const headers = {
			cookie,
			"sec-fetch-site": "same-origin",
			"x-requested-with": "HoBo-CD",
		};
		const read = async (actor = cookie) =>
			wire.parse(
				await (
					await fetch(`${url}/choices`, {
						headers: { ...headers, cookie: actor },
					})
				).json(),
			);
		expect((await fetch(url, { headers })).status).toBe(404);
		control.enabled = true;
		expect((await fetch(url)).status).toBe(403);
		expect(
			(await fetch(`${url}/choices`, { headers: { cookie } })).status,
		).toBe(403);
		expect((await fetch(`${url}?actor=reviewer`, { headers })).status).toBe(
			403,
		);
		const html = await fetch(url, { headers });
		expect(html.headers.get("content-security-policy")).toContain(
			"form-action 'none'",
		);
		const shell = await html.text();
		expect(shell).not.toContain(csrf);
		expect(shell).not.toContain(ids.planDigest);
		const first = await read();
		expect(first.choices.some((c) => c.request.verb === "approve")).toBe(false);
		expect(JSON.stringify(first)).not.toContain("foreign");
		expect(first.choices[0]?.selection).toMatchObject({
			members: [{ revision }],
			currency: "USD",
			targets: [{ recovery: "restore" }],
		});
		const reviewer = "actor=reviewer";
		const second = await read(reviewer);
		expect(second.choices).toHaveLength(11);
		expect(second.csrf).toBe(csrf);
		const request = (data: typeof first, verb: string) => {
			const choice = data.choices.find((c) => c.request.verb === verb);
			if (!choice) throw new Error("Unavailable choice");
			return choice.request;
		};
		const send = (
			input: ReturnType<typeof request>,
			actor = cookie,
			token = csrf,
		) =>
			fetch(`${origin}/v1/cd/actions/${input.verb}`, {
				method: "POST",
				headers: {
					cookie: actor,
					"content-type": "application/json",
					"x-csrf-token": token,
					origin,
				},
				body: JSON.stringify(
					input.verb === "inspect-source"
						? input
						: { ...input, reason: "Reviewed release" },
				),
			});
		const execute = request(first, "execute");
		expect(request(second, "execute").idempotencyKey).not.toEqual(
			execute.idempotencyKey,
		);
		expect(request(await read(), "execute")).toEqual(execute);
		expect(
			(await fetch(`${origin}/v1/cd/actions/execute`, { headers })).status,
		).toBe(405);
		expect((await send(execute, cookie, "wrong")).status).toBe(403);
		expect(
			response.parse(await (await send(request(second, "approve"))).json())
				.reason,
		).toBe("SELF_APPROVAL");
		expect(writes).toEqual([]);
		expect((await send(request(first, "inspect-source"))).status).toBe(200);
		for (const verb of [
			"adopt",
			"propose",
			"approve",
			"execute",
			"pause",
			"resume",
			"retry",
			"recover",
			"resolve-uncertain",
		]) {
			const actor = verb === "approve" ? reviewer : cookie;
			const command = request(await read(actor), verb);
			const pair = await Promise.all([
				send(command, actor),
				send(command, actor),
			]);
			expect(pair.map((r) => r.status)).toEqual([202, 202]);
			const accepted = response.parse(await pair[0].json());
			expect(accepted.operationId).toMatch(/^sha256:/u);
			expect(response.parse(await pair[1].json())).toEqual(accepted);
			expect(
				response.parse(
					await (await send(request(await read(actor), verb), actor)).json(),
				),
			).toEqual(accepted);
			expect(writes.filter((write) => write.verb === verb)).toHaveLength(1);
		}
		control.version++;
		expect((await send(request(second, "reject"), reviewer)).status).toBe(409);
		expect(request(await read(), "execute").idempotencyKey).not.toEqual(
			execute.idempotencyKey,
		);
		control.active = false;
		expect((await fetch(url, { headers })).status).toBe(401);
		expect((await send(execute)).status).toBe(401);
		expect(writes).toHaveLength(9);
	} finally {
		await world.close();
	}
});
