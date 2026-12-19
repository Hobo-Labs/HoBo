import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { z } from "zod";
import {
	checkAction,
	checkWidget,
	type ParsedAction,
} from "./_generated/cue/dashboard_widgets/parse.js";
import { definitions } from "./_generated/cue/dashboard_widgets/schema.js";
import type { WidgetView } from "./_generated/cue/dashboard_widgets/types.js";
import { ActionButton, WidgetFrame } from "./views.js";

type JsonSchema = z.core.JSONSchema.JSONSchema;

const cueDefinitions = definitions.$defs as Record<string, JsonSchema>;

function definitionProps(
	name: keyof typeof definitions.$defs,
	refs: Readonly<Record<string, z.ZodType>> = {},
) {
	const { properties = {}, required = [] } = cueDefinitions[name] ?? {};
	const mandatory = new Set(required);
	const keys = Object.keys(properties).sort(
		(a, b) => Number(mandatory.has(b)) - Number(mandatory.has(a)),
	);
	return z.object(
		Object.fromEntries(
			keys.map((key) => {
				const property = properties[key] ?? {};
				const field =
					refs[key] ??
					z.fromJSONSchema(
						property === true || property === false
							? property
							: { ...property, $defs: cueDefinitions },
					);
				return [key, mandatory.has(key) ? field : field.optional()];
			}),
		),
	);
}

export type WidgetViews = ReadonlyMap<string, WidgetView>;

export type ActionRequest = (action: ParsedAction) => void;

type WidgetData = Readonly<{ views: WidgetViews; onAction?: ActionRequest }>;

const WidgetDataContext = createContext<WidgetData | null>(null);

export function WidgetDataProvider({
	views,
	onAction,
	children,
}: Readonly<{
	views: WidgetViews;
	onAction?: ActionRequest;
	children: ReactNode;
}>) {
	const data = useMemo(
		() => (onAction === undefined ? { views } : { views, onAction }),
		[views, onAction],
	);
	return (
		<WidgetDataContext.Provider value={data}>
			{children}
		</WidgetDataContext.Provider>
	);
}

export function createWidgetLibrary(
	views: () => WidgetViews = () => new Map(),
	onAction?: ActionRequest,
) {
	const Widget = defineComponent({
		name: "Widget",
		description:
			"One read-only HoBo widget. kind is status, count, timeseries, table or log; source is the HoBo MCP observation tool it reads, such as monitoring-health; span is 1 to 4 grid columns.",
		props: definitionProps("Widget"),
		component: ({ props }) => {
			const data = useContext(WidgetDataContext);
			const widget = checkWidget(props);
			return widget.ok ? (
				<WidgetFrame
					widget={widget.value}
					view={(data?.views ?? views()).get(widget.value.id)}
				/>
			) : null;
		},
	});
	const ToolAction = defineComponent({
		name: "ToolAction",
		description:
			"A button for one HoBo MCP tool. The app asks the person before the tool runs. tool is the tool name, such as drift; summary says in plain words what the tool will do; input holds the tool's arguments as strings, numbers or booleans.",
		props: definitionProps("Action"),
		component: ({ props }) => {
			const data = useContext(WidgetDataContext);
			const action = checkAction(props);
			return action.ok ? (
				<ActionButton
					action={action.value}
					onAction={data ? data.onAction : onAction}
				/>
			) : null;
		},
	});
	const Dashboard = defineComponent({
		name: "Dashboard",
		description:
			"A titled grid of up to 24 HoBo widgets, with up to 8 optional actions.",
		props: definitionProps("Dashboard", {
			widgets: z.array(Widget.ref),
			actions: z.array(ToolAction.ref),
		}),
		component: ({ props, renderNode }) => (
			<section data-slot="dashboard">
				<h2 data-slot="dashboard-title">{String(props.title ?? "")}</h2>
				{props.actions ? (
					<div data-slot="dashboard-actions">{renderNode(props.actions)}</div>
				) : null}
				<div data-slot="dashboard-grid">{renderNode(props.widgets)}</div>
			</section>
		),
	});
	return createLibrary({
		root: "Dashboard",
		components: [Dashboard, Widget, ToolAction],
	});
}
