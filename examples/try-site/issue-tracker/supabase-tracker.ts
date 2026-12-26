import {
	createClient,
	isAuthApiError,
	isAuthSessionMissingError,
} from "@supabase/supabase-js";
import type { Issue, IssueTracker } from "./tracker.js";

type IssueRow = Issue & { readonly attachment_path: string | null };
type IssueChange = Partial<Omit<IssueRow, "id">>;
type Database = {
	public: {
		Tables: {
			issues: {
				Row: IssueRow;
				Insert: Pick<Issue, "title">;
				Update: IssueChange;
				Relationships: [];
			};
		};
		Views: Record<never, never>;
		Functions: Record<never, never>;
	};
};

const columns = "id, title, status, attachment";
const bucket = "attachments";
const pageSize = 100;
const longest = 200;

function checkTitle(title: string) {
	const trimmed = title.trim();
	if (trimmed === "" || [...trimmed].length > longest)
		throw new Error(`Give the issue a title of 1 to ${longest} characters.`);
	return trimmed;
}

export type SupabaseConnection = {
	readonly url: string;
	readonly publishableKey: string;
};

export function supabaseTracker(
	{ url, publishableKey }: SupabaseConnection,
	{ remember }: { readonly remember: boolean },
): IssueTracker {
	const client = createClient<Database>(url, publishableKey, {
		auth: { persistSession: remember, detectSessionInUrl: false },
	});
	const session = async () => {
		const { data, error } = await client.auth.getSession();
		if (error) throw error;
		return data.session;
	};
	const files = client.storage.from(bucket);
	const change = async (id: number, values: IssueChange) => {
		const { data } = await client
			.from("issues")
			.update(values)
			.eq("id", id)
			.select("id")
			.throwOnError();
		if (data.length !== 1) throw new Error(`You have no issue ${id}.`);
	};
	const attachmentPath = async (id: number) => {
		const { data } = await client
			.from("issues")
			.select("attachment_path")
			.eq("id", id)
			.maybeSingle()
			.throwOnError();
		if (!data) throw new Error(`You have no issue ${id}.`);
		return data.attachment_path;
	};
	const removeFile = async (path: string) => {
		const { error } = await files.remove([path]);
		if (error) throw error;
	};
	return {
		async signUp(email, password) {
			const { error } = await client.auth.signUp({ email, password });
			if (error) throw error;
		},
		async signIn(email, password) {
			const { error } = await client.auth.signInWithPassword({
				email,
				password,
			});
			if (error) throw error;
		},
		async signOut() {
			const { error } = await client.auth.signOut({ scope: "local" });
			if (error) throw error;
		},
		async account() {
			if (!(await session())) return undefined;
			const { data, error } = await client.auth.getUser();
			if (isAuthSessionMissingError(error)) return undefined;
			if (isAuthApiError(error) && [401, 403, 404].includes(error.status)) {
				await client.auth.signOut({ scope: "local" });
				return undefined;
			}
			if (error) throw error;
			return { id: data.user.id, email: data.user.email ?? "" };
		},
		watchAccount(onChange) {
			client.auth.onAuthStateChange((_event, current) =>
				onChange(current?.user.id),
			);
		},
		async list() {
			const issues: Issue[] = [];
			for (;;) {
				const { data } = await client
					.from("issues")
					.select(columns)
					.gt("id", issues.at(-1)?.id ?? 0)
					.order("id")
					.limit(pageSize)
					.throwOnError();
				issues.push(...data);
				if (data.length < pageSize) return issues;
			}
		},
		async create(title) {
			const { data } = await client
				.from("issues")
				.insert({ title: checkTitle(title) })
				.select(columns)
				.single()
				.throwOnError();
			return data;
		},
		rename: async (id, title) => change(id, { title: checkTitle(title) }),
		setStatus: (id, status) => change(id, { status }),
		async attach(id, name, content) {
			if ([...name].length > longest)
				throw new Error(
					`Choose a file with a name of up to ${longest} characters.`,
				);
			const current = await session();
			if (!current) throw new Error("Sign in first.");
			const replaced = await attachmentPath(id);
			const path = `${current.user.id}/${id}/${crypto.randomUUID()}`;
			const { error } = await files.upload(path, content);
			if (error) throw error;
			try {
				await change(id, { attachment: name, attachment_path: path });
			} catch (failure) {
				await removeFile(path).catch(() => undefined);
				throw failure;
			}
			if (replaced) await removeFile(replaced);
		},
		async readAttachment(id) {
			const path = await attachmentPath(id);
			if (!path) throw new Error(`Issue ${id} has no file.`);
			const { data, error } = await files.download(path);
			if (error) throw error;
			return data;
		},
		watch(onChange, onReady) {
			const channel = client
				.channel("issues", {
					config: { postgres_changes_options: { wait: true } },
				})
				.on(
					"postgres_changes",
					{ event: "*", schema: "public", table: "issues" },
					onChange,
				)
				.subscribe((status) => onReady(status === "SUBSCRIBED"));
			return async () => {
				await client.removeChannel(channel);
			};
		},
	};
}
