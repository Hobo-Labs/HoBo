import nod from "@hobo/example-nod/src/bindle.ts";

const ownerPage = "http://127.0.0.1:8790/operations";

export function localInstallPage(app: string) {
	const page = new URL(ownerPage);
	page.searchParams.set("app", app);
	return page.href;
}

export const nodInstallPage = localInstallPage(nod.name);
export const nodInstallGuide =
	"https://github.com/Hobo-Labs/HoBo/blob/main/examples/nod/README.md#start-the-assistant";
