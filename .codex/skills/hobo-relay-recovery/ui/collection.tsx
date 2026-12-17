import type { Spec } from "@json-render/core";
import {
	type ComponentRegistry,
	JSONUIProvider,
	Renderer,
} from "@json-render/react";
import { Button } from "@ui-sdk/react/button";
import {
	Field,
	FieldDescription,
	FieldError,
	FieldLabel,
} from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
	PasswordInput,
	PasswordInputControl,
	PasswordInputToggle,
} from "@ui-sdk/react/password-input";
import { createContext, useContext, useRef, useState } from "react";
import type { FieldInfo } from "./transport";
export const publicRules = new Map<string, [RegExp, string]>([
	[
		"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
		[
			/^[A-Za-z0-9_-]{1,80}$/,
			"Use up to 80 letters, digits, hyphens or underscores.",
		],
	],
	[
		"HOBO_CI_GITHUB_APP_ID",
		[/^[1-9]\d{0,15}$/, "Enter 1 to 16 digits, with no leading zero."],
	],
	[
		"HOBO_CI_GITHUB_APP_CLIENT_ID",
		[
			/^[A-Za-z0-9._-]{1,100}$/,
			"Use up to 100 letters, digits, periods, hyphens or underscores.",
		],
	],
	[
		"code",
		[/^[A-F0-9]{10}$/, "Enter the 10 characters from the private preview."],
	],
]);
type Values = Record<string, string>;
type Props = {
	items: FieldInfo[];
	label: string;
	initial?: Values;
	busy: boolean;
	send: (values: Values) => void;
	cancel?: () => void;
	edit?: () => void;
	draft?: boolean;
};
type Controls = Props & {
	values: Values;
	errors: Values;
	change: (name: string, value: string) => void;
	submit: () => void;
};
const Context = createContext<Controls | null>(null);
function useForm() {
	const ctx = useContext(Context);
	if (!ctx) throw new Error("Form unavailable");
	return ctx;
}
const registry: ComponentRegistry = {
	Group({ children }) {
		const ctx = useForm();
		return (
			<form
				onSubmit={(e) => {
					e.preventDefault();
					ctx.submit();
				}}
				onKeyDown={(e) => {
					if (
						e.key === "Enter" &&
						!e.nativeEvent.isComposing &&
						e.target instanceof HTMLInputElement
					) {
						e.preventDefault();
						ctx.submit();
					}
				}}
				noValidate
				autoComplete="off"
				className="hobo-fields"
			>
				{children}
			</form>
		);
	},
	Entry({ element }) {
		const { items, errors, values, change, busy } = useForm();
		const item = items[Number(element.props.index)];
		if (!item) return null;
		const { name, title, hint } = item;
		const control = {
			value: values[name] ?? "",
			onValueChange: (text: string) => change(name, text),
			required: true,
			disabled: busy,
		};
		return (
			<Field name={name} invalid={!!errors[name]}>
				<FieldLabel>{title}</FieldLabel>
				{publicRules.has(name) ? (
					<Input autoComplete="off" {...control} />
				) : (
					<PasswordInput autoComplete="off" {...control}>
						<PasswordInputControl />
						<PasswordInputToggle aria-label={"Show " + title} />
					</PasswordInput>
				)}
				<FieldDescription>{hint}</FieldDescription>
				{errors[name] && <FieldError>{errors[name]}</FieldError>}
			</Field>
		);
	},
	Actions() {
		const { cancel, busy, label, submit } = useForm();
		return (
			<div className="hobo-actions">
				<Button
					type="button"
					onClick={submit}
					disabled={busy}
					data-variant="primary"
				>
					{busy ? "Checking…" : label}
				</Button>
				{cancel && (
					<Button
						type="button"
						data-variant="secondary"
						disabled={busy}
						onClick={cancel}
					>
						Cancel
					</Button>
				)}
			</div>
		);
	},
};
export function collection(count: number): Spec {
	const names = Array.from({ length: count }, (_, index) => "field" + index);
	return {
		root: "group",
		elements: {
			group: { type: "Group", props: {}, children: [...names, "actions"] },
			...Object.fromEntries(
				names.map((name, index) => [
					name,
					{ type: "Entry", props: { index }, children: [] },
				]),
			),
			actions: { type: "Actions", props: {}, children: [] },
		},
	};
}
export function Collection(props: Props) {
	const [values, setValues] = useState<Values>(() =>
		Object.fromEntries(
			props.items.map((item) => [item.name, props.initial?.[item.name] ?? ""]),
		),
	);
	const [errors, setErrors] = useState<Values>({});
	const root = useRef<HTMLDivElement>(null);
	function change(name: string, value: string) {
		setValues((old) => ({ ...old, [name]: value }));
		setErrors((old) => ({ ...old, [name]: "" }));
		props.edit?.();
	}
	function submit() {
		if (props.busy) return;
		const issues: Values = {},
			answers: Values = {};
		for (const { name, title } of props.items) {
			const raw = values[name] ?? "";
			const value = name === "code" ? raw.trim().toUpperCase() : raw.trim();
			const rule = publicRules.get(name);
			if (!value) issues[name] = "Enter " + title + ".";
			else if (rule && !rule[0].test(value)) issues[name] = rule[1];
			else if (value.length > 32768)
				issues[name] = "This entry exceeds 32,768 characters.";
			else answers[name] = value;
		}
		if (
			new TextEncoder().encode(JSON.stringify(answers)).length > 48000 &&
			props.items[0]
		)
			issues[props.items[0].name] =
				"This encrypted form exceeds 48 KB. Use the connected store for larger documents.";
		setErrors(issues);
		const index = props.items.findIndex((item) => !!issues[item.name]);
		if (index >= 0) {
			root.current?.querySelectorAll("input")[index]?.focus();
			return;
		}
		props.send(answers);
	}
	return (
		<div ref={root}>
			<Context.Provider value={{ ...props, values, errors, change, submit }}>
				<JSONUIProvider registry={registry}>
					<Renderer spec={collection(props.items.length)} registry={registry} />
				</JSONUIProvider>
			</Context.Provider>
		</div>
	);
}
