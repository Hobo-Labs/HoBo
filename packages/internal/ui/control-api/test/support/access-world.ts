import { randomBytes } from "node:crypto";
import type { AccessRefusal, ApplicationAccess } from "../../src/index.js";
import { openApplicationWorld } from "./application-world.js";

const origin = "https://assistant.example.org";

export async function openAccessWorld(
	options: Pick<
		NonNullable<Parameters<typeof openApplicationWorld>[0]>,
		"code" | "viewer"
	> & { readonly origin?: string } = {},
) {
	let open: { id: string; expiresAtMs: number } | undefined;
	const handoff = {
		value: randomBytes(32).toString("hex"),
		refusal: undefined as AccessRefusal | undefined,
		offered: 0,
		revealed: 0,
		onRedeem() {},
		spend() {
			open = undefined;
		},
	};
	const access: ApplicationAccess = {
		available: async () => true,
		async offer() {
			if (handoff.refusal) return handoff.refusal;
			handoff.offered++;
			open = {
				id: randomBytes(32).toString("base64url"),
				expiresAtMs: Date.now() + 120_000,
			};
			return {
				status: "offered",
				handoffId: open.id,
				origin: options.origin ?? origin,
				validForMs: 120_000,
			};
		},
		async redeem(id) {
			const held = open?.id === id ? open : undefined;
			if (!held || Date.now() >= held.expiresAtMs) return "handoff_spent";
			open = undefined;
			handoff.revealed++;
			handoff.onRedeem();
			return { status: "revealed", origin, value: handoff.value };
		},
	};
	return { ...(await openApplicationWorld({ ...options, access })), handoff };
}
