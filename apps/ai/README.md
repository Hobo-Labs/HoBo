# HoBo AI Gateway

The gateway serves an authenticated HTTP API on loopback. Browser clients can import its routing code directly without a local server.
The [Bindle](src/bindle.ts) declares an API that depends on credentials and a usage store.

## Run locally

From the repository root, install the workspace dependencies and build the gateway and its dependencies.

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@hobo/ai... --filter=@hobo/cli...
pnpm --filter @hobo/ai test
```

Connect the HoBo owner store for the app directory. The launcher resolves
`owner://HOBO_AI_TOKEN` and the selected provider credentials at startup.
Use a separate, high-entropy gateway token. Restart after rotating a key.
Keep all credentials in the owner store.

| Provider prefix | Owner store entry |
| --- | --- |
| `cohere` | `COHERE_API_KEY` for reranking |
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `kilo` | `KILO_API_KEY` |
| `vercel` | `AI_GATEWAY_API_KEY` |

Set `HOBO_AI_MODELS` to a comma-separated list of provider/model IDs.
The first model for each provider participates in automatic chat routing.
Put chat models first and list additional models for explicit requests.
`PORT` defaults to 4312. The server listens on 127.0.0.1 and accepts bodies up to 1 MiB.

```sh
HOBO_AI_MODELS=openai/gpt-4.1-mini,openai/text-embedding-3-small pnpm --filter @hobo/ai start
```

Use `http://127.0.0.1:4312/v1` as the OpenAI client base URL and the gateway
token for bearer authentication. Use `GET /v1/models` to check configuration
without generating text. Model availability and actual prices depend on the provider.

## Requests

All routes require bearer authentication. Send JSON for POST requests.

| Route | Behavior |
| --- | --- |
| `GET /v1/models` | Lists the configured IDs and the `hobo-ai` automatic route. |
| `POST /v1/chat/completions` | Accepts messages, function tools, tool choice, sampling options, output limits and streaming. The `x-hobo-model` response header identifies the successful route. |
| `POST /v1/rerank`, `/v2/rerank` | Rank documents with a configured Cohere model such as `cohere/rerank-v3.5`. |
| `POST /v1/messages` | Forwards a configured Anthropic model to the Messages API. |
| `POST /v1/responses`, `/v1/embeddings`, `/v1/images/generations`, `/v1/audio/speech` | Forward matching OpenAI requests to the native APIs. Use a configured model that supports the operation. |
| `POST /quote` | Compares supported text models against a per-question estimate without sending the prompt. Public catalogs may be fetched. |
| `POST /run` | Executes a budgeted question and returns the answer, attempts and cost receipt. |

For chat, use `hobo-ai` for automatic balancing with provider cooldowns.
Set `providerOptions.gateway.only` to restrict providers and `order` to
prioritize them. For an explicit model, use `providerOptions.gateway.models`
for ordered fallback IDs. Only configure providers you trust with the prompt.
A failed chat request may be retried or sent to another eligible provider.

```json
{
  "model": "hobo-ai",
  "messages": [{ "role": "user", "content": "Name a fruit." }],
  "providerOptions": { "gateway": { "only": ["openai"] } },
  "stream": true
}
```

Use the same request body for `/quote` and `/run`.

```json
{
  "prompt": "Name a fruit.",
  "preference": "economy",
  "cents": 0.2,
  "policy": { "routes": [{ "tag": "openai", "id": "gpt-4.1-mini" }] }
}
```

The budgeted API accepts up to 500 characters, one model per provider and a
limit of 0 to 100 cents with up to four decimal places. Choose `economy`
for lowest estimated cost or `quality` for policy order. These routes use
HoBo's economics calculator and require known pricing. Kilo is chat-only.
An uncertain billing outcome stops budgeted fallback.

**The per-question estimate applies only to the budgeted API.** Configure
provider-side spending limits for hard caps.
Native routes preserve the provider API format. Chat accepts the subset described above.

## Team access and spend

The default account accepts the gateway token and has access to all configured models.
To isolate teams, set `HOBO_AI_ACCOUNTS` to a JSON array. Each team needs its own
owner store entry. For example, the following configuration reads
`owner://HOBO_AI_TOKEN_RESEARCH` and `owner://HOBO_AI_TOKEN_OPERATIONS`.

```json
[
  {"name":"research","credits":50,"monthly":10,"rpm":20,"models":["openai/gpt-4.1-mini"]},
  {"name":"operations","rpm":60}
]
```

`credits` sets the cumulative US dollar allocation, `monthly` caps spend in
the UTC calendar month and `rpm` limits dispatched requests over the previous
60 seconds. Omitted limits are unlimited. Changing the configured allocation
adjusts the available balance on restart. The provider bills the owner directly.

HoBo reserves the question budget or estimated maximum cost before dispatch.
For spend-limited teams, chat needs a priced model and an explicit `max_completion_tokens` or `max_tokens` limit. Responses uses `max_output_tokens` and Messages uses `max_tokens`.
Requests with insufficient credit return 402. Rate-limited requests return 429.
If a request ends without confirmed usage, its outstanding reservation remains
visible in `reserved`. Set `HOBO_AI_DATABASE` to select a SQLite file.
The default is `ai-usage.sqlite` under the HoBo home directory. Use
`:memory:` for isolated ephemeral tests. Use a separate database for each
deployment and keep account names stable across restarts.

## Usage API

All lookups are scoped to the authenticated account.

- `GET /v1/credits` returns the remaining allocation, cumulative spend, reservations
  and remaining monthly budget. Uncapped balances are null.
- `GET /v1/generation?id=...` returns model, provider, timing, finish reason,
  token counts and cost. Copy the ID from `x-generation-id` or the chat response
  `id`, including streamed chunks. Check `cost_known` before interpreting zero.
- `GET /v1/report?start_date=2026-01-01&end_date=2026-01-31&group_by=model`
  returns usage and cost over inclusive UTC dates. Group by day, user, tag,
  provider, model or credential_type. Use `date_part=hour` for hourly buckets.
  Filter with model, provider, user_id or comma-separated tags.
- `GET /v1/models/openai/gpt-4.1-mini/endpoints` describes the configured endpoint
  and pricing when available.

The ledger records user IDs and tags supplied with calls. Keep sensitive content
out of these fields. Prompts, completions and credentials are excluded.

## How HoBo prices model usage

The [catalog](core/catalog.ts) uses standard USD text rates per million tokens
from [OpenAI](https://developers.openai.com/api/docs/pricing) and
[Anthropic](https://platform.claude.com/docs/en/about-claude/pricing),
checked December 29, 2026. Check those sources before changing the rates.
The models API converts them to dollars per token. OpenRouter and Vercel
supply live catalog rates for budgeted questions, model discovery and chat.
For example, set `HOBO_AI_MODELS=vercel/anthropic/claude-sonnet-5.5,openrouter/openai/gpt-4.1-mini`
and configure `AI_GATEWAY_API_KEY` and `OPENROUTER_API_KEY`. The gateway reads
[OpenRouter](https://openrouter.ai/api/v1/models) and [Vercel](https://ai-gateway.vercel.sh/v1/models)
without keys or prompts. Check `pricing.source` in `GET /v1/models` for the URL
and retrieval time. Discovery caches successful lists for up to one minute.
Chat pins a price for reservation and settlement. A funded account cannot
use a missing or unsupported price. A budgeted `/run` refreshes prices before
dispatch and prefers a provider-reported charge over a token estimate.

HoBo's [economics calculator](../../packages/internal/economics/calculator/README.md)
prices uncached input, cache hits, five-minute writes, one-hour writes and
output separately. OpenAI includes cache hits in its input count. Claude
reports them separately. Above 100,000 total input tokens, Haiku 5.5's higher
rates apply to the whole request. Output includes billed reasoning tokens.

For example, GPT-4.1 mini with 1,000 input tokens including 800 cache hits and
100 output tokens costs (200 × $0.40 + 800 × $0.10 + 100 × $1.60) / 1,000,000
or $0.000320. Quotes assume no cache hits. The ledger rounds the combined
request cost up once to whole microdollars. A Claude Messages request with
cache controls reserves at the one-hour write rate until usage arrives.
Missing write durations and incomplete usage leave costs unknown. The ledger
keeps observed counts and the reservation when a Claude stream ends before
its final output count or cache writes lack a duration breakdown.

These estimates cover standard text generation. Provider-hosted tools,
nonstandard service tiers, multimodal charges, taxes, negotiated discounts
and account credits can change the invoice. Use the provider's statement
for reconciliation. The ledger reports unpriced generations separately.
The generation API identifies the cost basis. Only a provider-reported
receipt populates `upstream_inference_cost`. Reports split `total_cost` into
`estimated_cost`, `reported_cost` and `unclassified_cost` for older records.
Team spending limits use these estimates for routing. They never bill a card.
