import { create, toJson } from "@bufbuild/protobuf";
import { type Context, Hono } from "hono";

import {
	checkRecordDraft,
	checkSignInRequest,
} from "./_generated/cue/data_models/parse.js";
import {
	type PrivateRecord,
	PrivateRecordListSchema,
	PrivateRecordSchema,
	SessionSchema,
} from "./_generated/saas_pb.js";

export const FIXTURE_USERS = ["ada", "grace"] as const;

export interface SaasApiOptions {
	readonly newToken?: () => string;
}

function bearerToken(c: Context): string {
	return c.req.header("authorization")?.match(/^Bearer (\S+)$/u)?.[1] ?? "";
}

export function createSaasApi({
	newToken = () => crypto.randomUUID(),
}: SaasApiOptions = {}) {
	const ownerByToken = new Map<string, string>();
	const recordsById = new Map<string, PrivateRecord>();
	let recordsCreated = 0;

	const signedInUser = (c: Context) => ownerByToken.get(bearerToken(c));
	const signInRequired = (c: Context) =>
		c.json({ error: "sign in first" }, 401);

	return new Hono()
		.post("/sessions", async (c) => {
			const request = checkSignInRequest(await c.req.json().catch(() => null));
			if (!request.ok) return c.json({ error: "userId is required" }, 400);
			const userId = FIXTURE_USERS.find(
				(user) => user === request.value.userId,
			);
			if (!userId) return c.json({ error: "unknown fixture user" }, 401);
			const token = newToken();
			ownerByToken.set(token, userId);
			return c.json(
				toJson(SessionSchema, create(SessionSchema, { token, userId })),
				201,
			);
		})
		.delete("/sessions", (c) => {
			if (!ownerByToken.delete(bearerToken(c))) return signInRequired(c);
			return c.json({});
		})
		.get("/records", (c) => {
			const ownerId = signedInUser(c);
			if (!ownerId) return signInRequired(c);
			const records = [...recordsById.values()].filter(
				(record) => record.ownerId === ownerId,
			);
			return c.json(
				toJson(
					PrivateRecordListSchema,
					create(PrivateRecordListSchema, { ownerId, records }),
				),
			);
		})
		.post("/records", async (c) => {
			const ownerId = signedInUser(c);
			if (!ownerId) return signInRequired(c);
			const draft = checkRecordDraft(await c.req.json().catch(() => null));
			if (!draft.ok) return c.json({ error: "text must not be blank" }, 400);
			recordsCreated += 1;
			const record = create(PrivateRecordSchema, {
				id: `record-${recordsCreated}`,
				ownerId,
				text: draft.value.text,
			});
			recordsById.set(record.id, record);
			return c.json(toJson(PrivateRecordSchema, record), 201);
		})
		.get("/records/:id", (c) => {
			const ownerId = signedInUser(c);
			if (!ownerId) return signInRequired(c);
			const record = recordsById.get(c.req.param("id"));
			if (record?.ownerId !== ownerId) {
				return c.json({ error: "record not found" }, 404);
			}
			return c.json(toJson(PrivateRecordSchema, record));
		})
		.post("/reset", (c) => {
			const ownerId = signedInUser(c);
			if (!ownerId) return signInRequired(c);
			for (const [id, record] of recordsById) {
				if (record.ownerId === ownerId) recordsById.delete(id);
			}
			for (const [token, userId] of ownerByToken) {
				if (userId === ownerId) ownerByToken.delete(token);
			}
			return c.json(
				toJson(
					PrivateRecordListSchema,
					create(PrivateRecordListSchema, { ownerId }),
				),
			);
		});
}

export const app = createSaasApi();
