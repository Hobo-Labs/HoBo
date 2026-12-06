import { identifyCheckoutDeployment } from "./application.js";
import { startAwsHttpServer } from "@hobo/yard-aws/http-server";
import { checkoutSource } from "./aws-source.js";

identifyCheckoutDeployment("AWS Lambda");
await startAwsHttpServer(checkoutSource);
