import * as z from "zod";
import { paymentPlanEnvFields } from "../env";

export const polarEnvFields = {
  ...paymentPlanEnvFields,
  POLAR_ORGANIZATION_ACCESS_TOKEN: z.string({
    error: "POLAR_ORGANIZATION_ACCESS_TOKEN is required",
  }),
  POLAR_SANDBOX_MODE: z.string({ error: "POLAR_SANDBOX_MODE is required" }),
  POLAR_WEBHOOK_SECRET: z.string({ error: "POLAR_WEBHOOK_SECRET is required" }),
};
