import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "@hobo/testing-conformance/cloud";

import {
	DIGITALOCEAN_REDACTION_PROFILE,
	redactDigitalOceanText,
} from "../src/resolvers.js";

describeRedaction(
	"redactDigitalOceanText",
	redactDigitalOceanText,
	DIGITALOCEAN_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
