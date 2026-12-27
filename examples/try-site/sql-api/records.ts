import { isJsonString } from "@hobo/core/json";
import { jsonApi, readJsonObject, reply } from "../developer/example.js";

type SampleRecord = { readonly id: number; readonly title: string };

export type SqlStore = {
	readonly query: <Row>(
		sql: string,
		values?: readonly (string | number)[],
	) => Promise<readonly Row[]>;
};

const longest = 200;
const validTitle = /^[^\p{C}]+$/u;

export const createRecords = (store: SqlStore) =>
	store.query(
		"create table if not exists records (id integer generated always as identity primary key, title text not null)",
	);

export const recordsApi = (store: SqlStore) =>
	jsonApi(
		store,
		(request, path) => {
			if (request.method === "POST" && path === "/records")
				return addRecord(store, request);
			const id = /^\/records\/([1-9]\d{0,8})$/u.exec(path)?.[1];
			if (request.method === "GET" && id) return readRecord(store, Number(id));
			return undefined;
		},
		async ({ query }) => {
			await query("select 1");
		},
	);

async function addRecord({ query }: SqlStore, request: Request) {
	const title = (await readJsonObject(request))?.title;
	if (!isJsonString(title) || !validTitle.test(title) || title.length > longest)
		return reply(400, {
			error: `Send a title of 1 to ${longest} characters.`,
		});
	const [record] = await query<SampleRecord>(
		"insert into records (title) values ($1) returning id, title",
		[title],
	);
	if (!record) throw new Error("The database returned no record.");
	return reply(201, record);
}

async function readRecord({ query }: SqlStore, id: number) {
	const [record] = await query<SampleRecord>(
		"select id, title from records where id = $1",
		[id],
	);
	return record
		? reply(200, record)
		: reply(404, { error: `There is no record ${id}.` });
}
