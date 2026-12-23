import type { SweepSpec } from "@hobo/redaction-test-harness/linear-sweep";
import {
	itSweepsEachPattern,
	SWEPT_APART,
	type SweptApart,
} from "./pattern-sweep.js";

const ALNUM = "aZ9";
const SWEEP_SPECS = {
	"authorization header": {
		alphabet: ALNUM,
		words: [
			"authorization",
			"authorization:",
			'authorization="',
			"Authorization: Basic",
		],
	},
	"basic or token": {
		alphabet: ALNUM,
		words: ["Basic ", "Token ", "Token Ab"],
	},
	"mysql, mongodb or amqp url": {
		alphabet: ALNUM,
		words: ["mysql://", "mongodb+srv://", "amqps:"],
	},
	"secret key": {
		alphabet: ALNUM,
		words: [
			"token",
			"password=",
			"api_key:",
			'token="',
			"hobo-token://",
			"token: secret://",
		],
	},
	"prefixed key": {
		alphabet: ALNUM,
		words: ["sk_", "sk-", "ghp_", "xoxb-", "github_pat_"],
	},
} satisfies Readonly<Record<SweptApart, SweepSpec>>;

itSweepsEachPattern(SWEPT_APART, SWEEP_SPECS);
