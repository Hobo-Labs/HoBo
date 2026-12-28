---
type: Maintenance Note
title: "README review rubric"
description: "Score the first visit, local demo and reference links against observable checks."
tags: [hobo, documentation, maintenance]
---

# README review rubric

Score each check independently. Award one point for each observable result.
A broken quickstart or an unsupported production claim blocks acceptance at any score.
Keep Bo and the HoBo title centered above the badges. Preserve the [homepage](../../apps/site/src/pages/index.astro) slogan “Pack your bindle and hitch a ride — we'll find your app a home.”

| Reader task | First point | Second point |
| --- | --- | --- |
| Decide whether to try HoBo | Opening names the budget trigger and user benefit | Linked badges identify maturity, runtime and license |
| See the effect | A local GIF shows traffic moving between hosts | A second capture shows what happens when health fails |
| Read on a phone | At 320 px, each replay labels the hosts and weights without relying on color | Alt text and nearby prose explain both outcomes with animation off |
| Run the example | One ordered path covers prerequisites, submodules, install and build | The demo gives expected responses and cleanup instructions |
| Avoid surprises | A GitHub warning precedes the package commands | A note distinguishes local evidence from live provider guarantees |
| Find the next step | Direct links reach CI, CD and agent instructions | The demo precedes the repository map and maintenance instructions |
| Trust the details | Workflow claims match the active triggers | Relative links and fragments resolve and documentation coverage passes |

## Repeat the review

1. Follow the [quickstart](../../README.md#quickstart). Check that the three
   requests reach Lambda, reach the Worker and stop at the gateway, in order.
2. Separately, compare the [cutover](../assets/cutover.gif) and
   [rollback](../assets/rollback.gif) with the [proxy tests](../../packages/internal/economics/dispatcher/test/station-traffic-routing-cutover-e2e.test.ts).
   Read each frame at 320 px and check the page with images disabled.
3. To refresh the replays, record the proxy URL and plan IDs after each
   successful `port.apply`, then the totals and failures from `traffic.stop`.
   Show the seed and three applied plans in order. Use the plan weights for
   the bars and observed counts for the verdict. Timing is slowed for reading.
4. Resolve local links and heading IDs. Run `pnpm run docs:coverage`.
   Record the score and any untested assumptions.

## Evidence from the original review

The first review at `e7e90647b` scored 1/14. Adding the two mobile replays
raised it to 4/14. The rewritten draft reached 13/14 before a fix for the
non-interactive example server. The captures recorded 12 requests on
cutover and nine on rollback with zero failures. The current quickstart
uses a separate emulator demo and needs its own verification.
