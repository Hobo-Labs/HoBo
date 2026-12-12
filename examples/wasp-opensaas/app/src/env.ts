import { defineEnvValidationSchema } from "wasp/env";

import * as z from "zod";
import { googleAnalyticsEnvFields, plausibleEnvFields } from "./analytics/env";
import { authEnvFields } from "./auth/env";
import { demoAiAppEnvFields } from "./demo-ai-app/env";
import { fileUploadEnvFields } from "./file-upload/env";
import { lemonSqueezyEnvFields } from "./payment/lemonSqueezy/env";
import { polarEnvFields } from "./payment/polar/env";
import { stripeEnvFields } from "./payment/stripe/env";

// Wasp merges this schema with its built-in env var validations and uses it
// to validate `process.env` at server startup. Access the validated env vars
// with `import { env } from 'wasp/server'` instead of using `process.env` directly.
// https://wasp.sh/docs/project/env-vars#custom-env-var-validations
export const serverEnvValidationSchema = defineEnvValidationSchema(
  z.object({
    ...authEnvFields,
    ...stripeEnvFields,
    ...lemonSqueezyEnvFields,
    ...polarEnvFields,
    ...demoAiAppEnvFields,
    ...fileUploadEnvFields,
    ...plausibleEnvFields,
    ...googleAnalyticsEnvFields,
  }),
);
