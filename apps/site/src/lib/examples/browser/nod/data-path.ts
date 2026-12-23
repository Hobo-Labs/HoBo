export const nodRevision = "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5";

type SharingDefault = "on" | "off" | "unknown";
export type SharingDefaults = {
	usage: SharingDefault;
	traces: SharingDefault;
};

const reviewed = {
	revision: "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
	readOn: "December 23, 2026",
	usage: "on",
	traces: "off",
} as const;

export const sharingDefaults = (revision: string): SharingDefaults =>
	revision === reviewed.revision
		? { usage: reviewed.usage, traces: reviewed.traces }
		: { usage: "unknown", traces: "unknown" };

export const sharingKnown = ({ usage, traces }: SharingDefaults) =>
	usage !== "unknown" && traces !== "unknown";

const link = (href: string, text: string) =>
	`<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;

export function dataPath(defaults: SharingDefaults) {
	const known = sharingKnown(defaults);
	const items = {
		host: `<strong>Who runs it</strong> You do. Nod and its chats are saved in this browser. HoBo keeps no backup, and clearing this site’s data deletes them.`,
		model: `<strong>Chats</strong> HoBo AI shares chats across the models that are ready. Hosted models receive your conversation, Nod’s notes about you and what Nod reads for you. Free ones may keep chats and train on them.${
			known
				? " To use only SmolLM2 here, open HoBo AI on the Examples page and choose “Keep chats on this device”."
				: ""
		}`,
		apps: `<strong>Email, calendar and contacts</strong> Nod can’t reach them here. On your own Nod server, managed app requests and results pass through n8n’s connection service and Composio by default. Connecting n8n is optional too.`,
		sharing: known
			? `<strong>Usage sharing</strong> For new owners, Nod starts with usage sharing ${defaults.usage} and conversation traces ${defaults.traces}. HoBo turns both off here.`
			: `<strong>Usage sharing</strong> We haven’t confirmed what this version of Nod shares by default. Check before you chat.`,
	};
	const list = Object.entries(items)
		.map(([id, text]) => `<li data-data-path="${id}">${text}</li>`)
		.join("");
	const source = known
		? ` Defaults come from Nod’s ${link(
				`https://github.com/n8n-io/nod/blob/${reviewed.revision}/docs/src/content/docs/trust/privacy.md`,
				"privacy guide",
			)}, read on ${reviewed.readOn}.`
		: "";
	return `<ul>${list}</ul><p>Find Nod’s own choices in Settings → Privacy &amp; data.${source}</p>`;
}
