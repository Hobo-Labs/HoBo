import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ana = "00000000-0000-4000-8000-00000000000a";
const bo = "00000000-0000-4000-8000-00000000000b";
const supabaseStandIn = `
  create role anon;
  create role authenticated;
  create schema auth;
  create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);
  create table storage.objects (id bigint generated always as identity, bucket_id text, name text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable
    as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  grant usage on schema auth, storage to anon, authenticated;
  grant all on storage.objects to anon, authenticated;
  create publication supabase_realtime;
  insert into auth.users values ('${ana}'), ('${bo}');
`;

describe("issue tracker access rules", () => {
	let database: PGlite;

	beforeAll(async () => {
		database = await PGlite.create();
		await database.exec(supabaseStandIn);
		await database.exec(
			await readFile(
				new URL("../issue-tracker/schema.sql", import.meta.url),
				"utf8",
			),
		);
	});
	beforeEach(() =>
		database.exec(
			"truncate public.issues restart identity; delete from storage.objects",
		),
	);
	afterAll(() => database.close());

	const as = (
		role: "anon" | "authenticated",
		account: string,
		sql: string,
		values: unknown[] = [],
	) =>
		database.transaction(async (transaction) => {
			await transaction.exec(`set local role ${role}`);
			await transaction.query(
				"select set_config('request.jwt.claim.sub', $1, true)",
				[account],
			);
			return (await transaction.query(sql, values)).rows;
		});
	const add = (account: string, title: string) =>
		as(
			"authenticated",
			account,
			"insert into issues (title) values ($1) returning id",
			[title],
		);

	it("lets an account add, rename, complete and reopen its issue", async () => {
		await add(ana, "Repair the drawer");
		for (const [title, status] of [
			["Repair the top drawer", "done"],
			["Repair the top drawer", "open"],
		])
			expect(
				await as(
					"authenticated",
					ana,
					"update issues set title = $1, status = $2 returning title, status",
					[title, status],
				),
			).toEqual([{ title, status }]);
	});

	it("hides an issue from every other account", async () => {
		await add(ana, "Repair the drawer");
		expect(await as("authenticated", bo, "select id from issues")).toEqual([]);
		expect(
			await as(
				"authenticated",
				bo,
				"update issues set status = 'done' returning id",
			),
		).toEqual([]);
		expect(await as("authenticated", ana, "select status from issues")).toEqual(
			[{ status: "open" }],
		);
	});

	it.each([
		[
			"choose another owner",
			`insert into issues (title, owner) values ('A', '${bo}')`,
		],
		["give an issue away", `update issues set owner = '${bo}'`],
		["delete an issue", "delete from issues"],
	])("doesn’t let an account %s", async (_, sql) => {
		await add(ana, "Repair the drawer");
		await expect(as("authenticated", ana, sql)).rejects.toThrow(
			"permission denied",
		);
	});

	it.each(["select id from issues", "insert into issues (title) values ('A')"])(
		"refuses a visitor: %s",
		async (sql) => {
			await expect(as("anon", "", sql)).rejects.toThrow("permission denied");
		},
	);

	it.each(["", " padded", "a".repeat(201)])(
		"refuses the title %j",
		async (title) => {
			await expect(add(ana, title)).rejects.toThrow("issues_title_check");
		},
	);

	it("refuses a status other than open or done", async () => {
		await add(ana, "Repair the drawer");
		await expect(
			as("authenticated", ana, "update issues set status = 'lost'"),
		).rejects.toThrow("issues_status_check");
	});

	it("keeps a file’s name and its place together", async () => {
		await add(ana, "Repair the drawer");
		await expect(
			as("authenticated", ana, "update issues set attachment = 'note.txt'"),
		).rejects.toThrow("issues_check");
	});

	it("keeps attachments in each account’s own private folder", async () => {
		const store = (account: string, name: string) =>
			as(
				"authenticated",
				account,
				"insert into storage.objects (bucket_id, name) values ('attachments', $1)",
				[name],
			);
		await store(ana, `${ana}/1`);
		await expect(store(bo, `${ana}/2`)).rejects.toThrow("row-level security");
		await expect(store(ana, "1")).rejects.toThrow("row-level security");
		const read = "select name from storage.objects";
		expect(await as("authenticated", ana, read)).toEqual([
			{ name: `${ana}/1` },
		]);
		expect(await as("authenticated", bo, read)).toEqual([]);
		expect(await as("anon", "", read)).toEqual([]);
		const remove = "delete from storage.objects returning name";
		expect(await as("authenticated", bo, remove)).toEqual([]);
		expect(await as("authenticated", ana, remove)).toEqual([
			{ name: `${ana}/1` },
		]);
		expect(
			(await database.query("select public from storage.buckets")).rows,
		).toEqual([{ public: false }]);
	});
});
