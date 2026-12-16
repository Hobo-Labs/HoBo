import { verifyParser } from "../../calculator/model/parser.mts";
import { verifySchemas } from "../../calculator/model/schema.mts";

let verified = false;
export function verifyNetworkParser() {
	if (verified) return;
	verifyParser(new URL("../dist/_generated/cue/", import.meta.url), [
		"Network",
	]);

	verifySchemas(
		new URL("../dist/_generated/cue/", import.meta.url),
		"routing.cue",
	);
	verified = true;
}
