---
type: CI Guide
title: "HoBo CI One-Prompt Setup Guide"
description: "Set up HoBo CI for a GitHub Actions repository from a single prompt: connect the repository and GitHub App, commit a runner order in .hobo/ci.json, preview routing, plan and apply workflow updates, optionally add machines or adopted runners, and verify activity."
tags: [hobo, ci, setup, workflows, guide]
---

# HoBo CI One-Prompt Setup Guide

Use this guide when setting up HoBo CI for a GitHub Actions repository from a single prompt or operator session.

For an isolated read-only agent trial, follow [Operate a read-only CI agent pilot](agent-operations.md).

## Prerequisites

- The `hobo` CLI installed (`hobo --help`).
- A GitHub repository checkout with `.github/workflows/*.yml`.
- A configured secret store (`choose_secret_store` or `hobo ci connect`); HoBo connects to GitHub exclusively through its own GitHub App and never stores personal tokens or Actions secrets.

## Single-Prompt Setup Steps

1. **Connect the repository and GitHub App:**

   ```sh
   hobo ci connect
   ```

   Follow the owner hand-off link to install HoBo's GitHub App on the repository.

2. **Define the repository runner order in `.hobo/ci.json`:**

   ```json
   {
     "runnerOrder": {
       "steps": [
         { "key": "machine" },
         { "key": "depot", "spendLimitUsd": 50 },
         { "key": "github", "minutesLimitPercent": 80 },
         { "key": "github" }
       ],
       "skipUnhealthy": true,
       "autoSizeVcpus": 4,
       "retry": { "enabled": true, "runner": "other", "max": 2 }
     },
     "checks": {
       "prTitle": { "types": ["feat", "fix", "chore", "docs", "refactor", "test"] },
       "lint": true
     }
   }
   ```

   **The limits in this file do not cap what the relay spends.** `hobo ci route`
   and the `explain_route` MCP tool use `runnerOrder`, with its
   `spendLimitUsd` and `minutesLimitPercent`, to show which runner your order
   would pick. The relay does not follow it when it places a job:

   | How the job is placed | What picks the runner | Where spending is limited |
   | --- | --- | --- |
   | The relay leases a runner for a `hobo` job | Price and budget among the account's offers | `budgetMicros` on the account and on each offer, in the [relay's configuration](../../apps/relay/CONFIG-SERVICE.md#what-the-folder-holds) (`HOBO_CI_CONFIG_JSON`, or the `HOBO_CI_CONFIG` file on a relay you host) |
   | A workflow calls `POST /ci/providers/route` | The provider priority saved at `/ci/providers` | Not in HoBo. The provider bills you directly, so set a limit in its own account |

   [Preference order and economic allocation](../../packages/internal/ci/core/RUNNER-ORDER.md#preference-order-and-economic-allocation)
   explains the difference.

3. **Preview routing without modifying workflows:**

   ```sh
   hobo ci route --machine self-hosted --depot auto --github ubuntu-24.04 --json
   ```

4. **Plan and apply workflow updates (never commits automatically):**

   ```sh
   hobo ci init --json
   hobo ci init --apply all
   git diff .github/workflows/
   ```

   Before you merge, set the budgets in the table in step 2. A limit in
   `runnerOrder` does not hold a job that a HoBo label sends to the relay.

   Review the diff, then commit and open a pull request to enable HoBo routing.

5. **Optionally connect a personal machine or adopt an existing self-hosted runner:**

   ```sh
   hobo ci machine connect --repo <owner/name>
   hobo ci runners list
   hobo ci runners adopt <runner-id>
   ```

6. **Verify live activity, usage, performance, and provider health:**

   ```sh
   hobo ci activity --since 7d --json
   hobo ci usage --json
   hobo ci performance --json
   hobo ci provider-health --json
   ```
