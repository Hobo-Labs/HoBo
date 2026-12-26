export type IssueStatus = "open" | "done";

export type Issue = {
	readonly id: number;
	readonly title: string;
	readonly status: IssueStatus;
	readonly attachment: string | null;
};

export type Account = { readonly id: string; readonly email: string };

export interface IssueTracker {
	readonly signUp: (email: string, password: string) => Promise<void>;
	readonly signIn: (email: string, password: string) => Promise<void>;
	readonly signOut: () => Promise<void>;
	readonly account: () => Promise<Account | undefined>;
	readonly watchAccount: (onChange: (id: string | undefined) => void) => void;
	readonly list: () => Promise<readonly Issue[]>;
	readonly create: (title: string) => Promise<Issue>;
	readonly rename: (id: number, title: string) => Promise<void>;
	readonly setStatus: (id: number, status: IssueStatus) => Promise<void>;
	readonly attach: (id: number, name: string, content: Blob) => Promise<void>;
	readonly readAttachment: (id: number) => Promise<Blob>;
	readonly watch: (
		onChange: () => void,
		onReady: (ready: boolean) => void,
	) => () => Promise<void>;
}
