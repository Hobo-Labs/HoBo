import type { Provider } from "./types.js";

export const ANYWHERE = "Anywhere";
export const regions = [ANYWHERE, "European Union", "United States"] as const;
export type Region = (typeof regions)[number];
export type HostingNeeds = {
	readonly limit: string;
	readonly region: Region;
	readonly connectedOnly: boolean;
	readonly credit:
		| {
				readonly provider: Provider;
				readonly amount: string;
				readonly expires: string;
		  }
		| undefined;
};
export const defaultNeeds: HostingNeeds = {
	limit: "5",
	region: ANYWHERE,
	connectedOnly: false,
	credit: undefined,
};
