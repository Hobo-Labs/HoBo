import { expect, it } from "vitest";
import { visitPublicSite } from "../steps/implementations.ts";

it("explains HoBo and opens the getting-started guide", { timeout: 60_000 }, async () => {
  const visit = await visitPublicSite();
  expect(visit.title).toContain("HoBo");
  expect(visit.heading).toMatch(/find your\s+app a home/u);
  expect(visit.description).toContain("healthy cloud provider");
  expect(visit.description).toContain("fits your budget");
  expect(visit.nextAction).toBe("Run locally");
  expect(visit.guidePath).toBe("/HoBo/guide/getting-started/");
  expect(visit.guideHeading).toContain("Getting started");
});
