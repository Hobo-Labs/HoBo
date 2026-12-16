import { verifyParser } from "../../calculator/model/parser.mts";

let verified = false;
export function verifyNetworkParser() {
	if (verified) return;
	verifyParser(new URL("../dist/_generated/cue/", import.meta.url), [
		"Network",
	]);

	verified = true;
}
