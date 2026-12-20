import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "@hobo/testing-conformance/cloud";

import { AZURE_REDACTION_PROFILE, redactAzureText } from "../src/resolvers.js";

describeRedaction(
	"redactAzureText",
	redactAzureText,
	AZURE_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
