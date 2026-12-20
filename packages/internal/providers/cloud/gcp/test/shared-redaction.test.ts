import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "@hobo/testing-conformance/cloud";

import { GCP_REDACTION_PROFILE, redactGcpText } from "../src/resolvers.js";

describeRedaction(
	"redactGcpText",
	redactGcpText,
	GCP_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
