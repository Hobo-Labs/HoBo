import { identifyCheckoutDeployment } from "./application.js";
import { startAwsHttpServer } from "@hobo/iac-alchemy/aws/http-server";
import { checkoutSource } from "./aws-source.js";

identifyCheckoutDeployment("AWS Lambda");
await startAwsHttpServer(checkoutSource);
