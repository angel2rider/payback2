# Provider and model inventory (measured 2026-12-06)

Generated from `opencode models` (403 IDs), [models.dev](https://models.dev/api.json) (OpenCodeV2 catalog costs), the authenticated Numes `GET /api/v1/models`, and the public OpenRouter `GET /api/v1/models`. Provider ranking and the "do not use agentrouter" rule are user requirements, not catalog facts.

## Ranking and summary

| Rank | Provider | Listed | Free | Paid | Unknown | Connected | Note |
|---:|---|---:|---:|---:|---:|:---:|---|
| 1 | `opencode` | 12 | 12 | 0 | 0 | yes | Built-in OpenCode provider. All listed IDs have cost 0 in models.dev; most carry an explicit `-free` suffix. Auth provider `opencode` is connected. |
| 2 | `nvidia` | 13 | 13 | 0 | 0 | yes | NVIDIA NIM catalog, cost 0 in the live OpenCode catalog. Availability was verified through delegated tasks in this project, even without a dedicated local auth-store entry; check `/models` in each project. |
| 3 | `numes` | 10 | 2 | 1 | 7 | yes | Authenticated live catalogue: exactly 2 `:free` IDs with all USD rates 0. Free endpoints require verified email and have separate rate limits. |
| 4 | `openrouter` | 332 | 16 | 316 | 0 | yes | Effective OpenCode catalog: 16 zero-priced IDs of 332. The public upstream catalogue also exposes 16 zero-priced IDs, including 14 text/tool entries; composition changes often. |
| 5 | `google` | 18 | 2 | 16 | 0 | yes | Gemini API: two Gemma IDs have cost 0 in the live catalog; other IDs are priced. Free-tier quotas are account-dependent, and free-tier content may be used to improve Google products. |
| 6 | `kilo-free` | 5 | 2 | 0 | 3 | yes | Free gateway at https://ai-gateway.kilo.ai/api/v1. Only `particle-1` and `openrouter-free` currently resolve to live zero-priced upstream IDs; the other three local aliases are stale. |
| 7 | `groq` | 2 | 0 | 2 | 0 | yes | models.dev reports paid token prices for both enabled IDs. Groq also has a free plan with low rate limits; it is suitable only for short tasks and is not an unlimited free provider. |
| 8 | `cerebras` | 2 | 0 | 2 | 0 | yes | models.dev reports cost > 0 for both listed IDs. Official FAQ says there is no permanent free tier; only a time-limited trial credit. |
| 9 | `runcrate` | 5 | 0 | 5 | 0 | yes | Custom OpenAI-compatible provider at https://api.runcrate.ai/v1. All listed IDs are priced in models.dev; a local key file exists but no dedicated auth-store entry was found. |
| 10 | `agentrouter-chat` | 2 | 0 | 0 | 2 | yes | DO NOT USE by user instruction. Same local proxy as agentrouter; chat-flavoured provider. |
| 11 | `agentrouter` | 2 | 0 | 0 | 2 | yes | DO NOT USE by user instruction. Local proxy at http://127.0.0.1:8788/v1; `agentrouter/gpt-6.2-sol` is the global configured default, but not this session's selected model. Do not change the global default without user approval. |

Free means zero effective catalog input/output price, an explicit `:free`/`-free` route, or a separately verified free upstream route. It does **not** mean unlimited: OpenCode free models are limited-time offers, NVIDIA hosted access is trial/prototyping access, and provider quotas/account eligibility vary. Unknown pricing is never treated as free. Re-check the exact ID and make a small request before relying on a route.

## Free shortlist (use these for subagents)

- `opencode`: `opencode/big-pickle`, `opencode/deepseek-v4.1-flash-free`, `opencode/flint-40b-free`, `opencode/hy4-flash-free`, `opencode/iceman-free`, `opencode/mimo-v2.6-flash-free`, `opencode/nemotron-3.5-lightning-free`, `opencode/nemotron-3.5-super-vl-free`, `opencode/seaglass-alpha-free`, `opencode/subq-savant-1.4-free`, `opencode/tidepool-alpha-free`, `opencode/tinsel-alpha-free`
- `nvidia`: `nvidia/minimaxai/minimax-m3.1-flash`, `nvidia/mistralai/mistral-large-4-1t-a52b`, `nvidia/moonshotai/kimi-k3.1-pro`, `nvidia/nvidia/ising-calibration-1.5-31b`, `nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `nvidia/nvidia/nemotron-3-ultra-550b-a55b`, `nvidia/nvidia/nemotron-3.5-bolt-e4b`, `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`, `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b`, `nvidia/nvidia/riva-translate-4b-instruct-v2`, `nvidia/poolside/laguna-xs-2.1`, `nvidia/stepfun-ai/step-5-preview`, `nvidia/thinkingmachines/inkling-2-small`
- `openrouter`: `openrouter/baidu/ernie-5.5-flash-preview:free`, `openrouter/google/gemma-4-26b-a4b-it:free`, `openrouter/google/gemma-4-31b-it:free`, `openrouter/liquid/lfm-3-1.7b:free`, `openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`, `openrouter/nvidia/nemotron-3.5-lightning:free`, `openrouter/nvidia/nemotron-3.5-super-vl:free`, `openrouter/openrouter/auto`, `openrouter/openrouter/free`, `openrouter/openrouter/fusion`, `openrouter/openrouter/pareto-code`, `openrouter/particle-ai/particle-1:free`, `openrouter/recursive/flint-v1.1:free`, `openrouter/scaledown/toolcall:free`, `openrouter/stealth/tinsel-alpha`
- `numes`: `numes/amazon/ergo-1.0:free`, `numes/deepseek/deepseek-v4.1-flash:free`
- `google`: `google/gemma-4-26b-a4b-it`, `google/gemma-4-31b-it`
- `kilo-free`: `kilo-free/particle-1`, `kilo-free/openrouter-free` (the other three local aliases are stale; live upstream pricing is not exposed through OpenCode)

## Full model list

### `opencode` (12)

Built-in OpenCode provider. All listed IDs have cost 0 in models.dev; most carry an explicit `-free` suffix. Auth provider `opencode` is connected.

- `opencode/big-pickle` — FREE (catalog)
- `opencode/deepseek-v4.1-flash-free` — FREE (catalog)
- `opencode/flint-40b-free` — FREE (catalog)
- `opencode/hy4-flash-free` — FREE (catalog)
- `opencode/iceman-free` — FREE (catalog)
- `opencode/mimo-v2.6-flash-free` — FREE (catalog)
- `opencode/nemotron-3.5-lightning-free` — FREE (catalog)
- `opencode/nemotron-3.5-super-vl-free` — FREE (catalog)
- `opencode/seaglass-alpha-free` — FREE (catalog)
- `opencode/subq-savant-1.4-free` — FREE (catalog)
- `opencode/tidepool-alpha-free` — FREE (catalog)
- `opencode/tinsel-alpha-free` — FREE (catalog)

### `nvidia` (13)

NVIDIA NIM catalog, cost 0 in the live OpenCode catalog. Delegated tasks have succeeded in this project despite no dedicated local auth-store entry. NVIDIA officially limits no-cost hosted access to prototyping subject to account/model/traffic limits; this is not unlimited or production-free inference.

- `nvidia/minimaxai/minimax-m3.1-flash` — FREE (catalog)
- `nvidia/mistralai/mistral-large-4-1t-a52b` — FREE (catalog)
- `nvidia/moonshotai/kimi-k3.1-pro` — FREE (catalog)
- `nvidia/nvidia/ising-calibration-1.5-31b` — FREE (catalog)
- `nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` — FREE (catalog)
- `nvidia/nvidia/nemotron-3-ultra-550b-a55b` — FREE (catalog)
- `nvidia/nvidia/nemotron-3.5-bolt-e4b` — FREE (catalog)
- `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` — FREE (catalog)
- `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` — FREE (catalog)
- `nvidia/nvidia/riva-translate-4b-instruct-v2` — FREE (catalog)
- `nvidia/poolside/laguna-xs-2.1` — FREE (catalog)
- `nvidia/stepfun-ai/step-5-preview` — FREE (catalog)
- `nvidia/thinkingmachines/inkling-2-small` — FREE (catalog)

### `openrouter` (332)

Live public catalogue: 16 zero-priced IDs of 464. An `openrouter` auth entry is connected.

- `openrouter/~anthropic/claude-fable-latest` — PAID
- `openrouter/~anthropic/claude-haiku-latest` — PAID
- `openrouter/~anthropic/claude-opus-latest` — PAID
- `openrouter/~anthropic/claude-sonnet-latest` — PAID
- `openrouter/~deepseek/deepseek-flash-latest` — PAID
- `openrouter/~deepseek/deepseek-flash-latest:tee` — PAID
- `openrouter/~deepseek/deepseek-pro-latest` — PAID
- `openrouter/~deepseek/deepseek-v4-flash-latest` — PAID
- `openrouter/~google/gemini-carbon-latest` — PAID
- `openrouter/~google/gemini-flash-latest` — PAID
- `openrouter/~google/gemini-hydrogen-latest` — PAID
- `openrouter/~google/gemini-neon-latest` — PAID
- `openrouter/~google/gemini-pro-latest` — PAID
- `openrouter/~moonshotai/kimi-latest` — PAID
- `openrouter/~moonshotai/kimi-pro-latest` — PAID
- `openrouter/~openai/gpt-astra-latest` — PAID
- `openrouter/~openai/gpt-luna-latest` — PAID
- `openrouter/~openai/gpt-mini-latest` — PAID
- `openrouter/~openai/gpt-sol-latest` — PAID
- `openrouter/~openai/gpt-terra-latest` — PAID
- `openrouter/~x-ai/grok-latest` — PAID
- `openrouter/~z-ai/glm-flash-latest` — PAID
- `openrouter/~z-ai/glm-flash-latest:tee` — PAID
- `openrouter/~z-ai/glm-latest` — PAID
- `openrouter/aion-labs/aion-2.0` — PAID
- `openrouter/aion-labs/aion-3.0` — PAID
- `openrouter/aion-labs/aion-3.0-mini` — PAID
- `openrouter/aion-labs/aion-3.5` — PAID
- `openrouter/aion-labs/aion-3.5-mini` — PAID
- `openrouter/aion-labs/aion-rp-llama-3.1-8b` — PAID
- `openrouter/amazon/ergo-1.0` — PAID
- `openrouter/amazon/nova-2-lite-v1` — PAID
- `openrouter/amazon/nova-lite-v1` — PAID
- `openrouter/amazon/nova-micro-v1` — PAID
- `openrouter/amazon/nova-pro-v1` — PAID
- `openrouter/anthropic/claude-fable-5` — PAID
- `openrouter/anthropic/claude-fable-5.1` — PAID
- `openrouter/anthropic/claude-fable-5.2` — PAID
- `openrouter/anthropic/claude-haiku-4.5` — PAID
- `openrouter/anthropic/claude-haiku-5.5` — PAID
- `openrouter/anthropic/claude-opus-4.1` — PAID
- `openrouter/anthropic/claude-opus-4.5` — PAID
- `openrouter/anthropic/claude-opus-4.6` — PAID
- `openrouter/anthropic/claude-opus-4.7` — PAID
- `openrouter/anthropic/claude-opus-4.8` — PAID
- `openrouter/anthropic/claude-opus-5` — PAID
- `openrouter/anthropic/claude-opus-5.5` — PAID
- `openrouter/anthropic/claude-sonnet-4.5` — PAID
- `openrouter/anthropic/claude-sonnet-4.6` — PAID
- `openrouter/anthropic/claude-sonnet-5` — PAID
- `openrouter/anthropic/claude-sonnet-5.5` — PAID
- `openrouter/baidu/ernie-5.5-flash-preview:free` — FREE (catalog)
- `openrouter/baidu/ernie-light-dt-1.0-intl` — PAID
- `openrouter/bytedance-seed/seed-2-1-turbo` — PAID
- `openrouter/bytedance-seed/seed-2.0-lite` — PAID
- `openrouter/bytedance-seed/seed-2.0-mini` — PAID
- `openrouter/bytedance/ui-tars-1.5-7b` — PAID
- `openrouter/cognitivecomputations/dolphin-mistral-24b-venice-edition` — PAID
- `openrouter/cohere/command-a` — PAID
- `openrouter/cohere/command-a-plus` — PAID
- `openrouter/cohere/command-r-08-2024` — PAID
- `openrouter/cohere/command-r-plus-08-2024` — PAID
- `openrouter/cohere/command-r7b-12-2024` — PAID
- `openrouter/deepseek/deepseek-chat` — PAID
- `openrouter/deepseek/deepseek-chat-v3-0324` — PAID
- `openrouter/deepseek/deepseek-chat-v3.1` — PAID
- `openrouter/deepseek/deepseek-r1-0528` — PAID
- `openrouter/deepseek/deepseek-v3.1-terminus` — PAID
- `openrouter/deepseek/deepseek-v3.2` — PAID
- `openrouter/deepseek/deepseek-v3.2-exp` — PAID
- `openrouter/deepseek/deepseek-v4-flash` — PAID
- `openrouter/deepseek/deepseek-v4-flash-0731` — PAID
- `openrouter/deepseek/deepseek-v4-flash-vision-exp` — PAID
- `openrouter/deepseek/deepseek-v4-pro` — PAID
- `openrouter/deepseek/deepseek-v4-pro-0813` — PAID
- `openrouter/deepseek/deepseek-v4.1-flash` — PAID
- `openrouter/deepseek/deepseek-v4.1-flash-1017` — PAID
- `openrouter/deepseek/deepseek-v4.1-flash-1017:tee` — PAID
- `openrouter/elorian/glimpse` — PAID
- `openrouter/fireworks/ember-1` — PAID
- `openrouter/google/gemini-2.5-pro-preview` — PAID
- `openrouter/google/gemini-3-flash-preview` — PAID
- `openrouter/google/gemini-3.1-flash-lite` — PAID
- `openrouter/google/gemini-3.1-flash-lite-preview` — PAID
- `openrouter/google/gemini-3.1-pro-preview` — PAID
- `openrouter/google/gemini-3.1-pro-preview-customtools` — PAID
- `openrouter/google/gemini-3.5-flash` — PAID
- `openrouter/google/gemini-3.5-flash-lite` — PAID
- `openrouter/google/gemini-3.6-flash` — PAID
- `openrouter/google/gemini-3.7-flash` — PAID
- `openrouter/google/gemini-3.8-flash` — PAID
- `openrouter/google/gemini-4-argon` — PAID
- `openrouter/google/gemini-4-carbon` — PAID
- `openrouter/google/gemini-4-hydrogen` — PAID
- `openrouter/google/gemini-4-neon` — PAID
- `openrouter/google/gemma-2-27b-it` — PAID
- `openrouter/google/gemma-3-12b-it` — PAID
- `openrouter/google/gemma-3-27b-it` — PAID
- `openrouter/google/gemma-3-4b-it` — PAID
- `openrouter/google/gemma-4-26b-a4b-it` — PAID
- `openrouter/google/gemma-4-26b-a4b-it:free` — FREE (catalog)
- `openrouter/google/gemma-4-31b-it` — PAID
- `openrouter/google/gemma-4-31b-it:free` — FREE (catalog)
- `openrouter/gryphe/mythomax-l2-13b` — PAID
- `openrouter/ibm-granite/granite-4.2-8b` — PAID
- `openrouter/inclusionai/ling-3.0-flash` — PAID
- `openrouter/inclusionai/ling-3.0-flash-vl` — PAID
- `openrouter/inclusionai/ling-3.1-flash` — PAID
- `openrouter/inclusionai/ling-3.2-air` — PAID
- `openrouter/inclusionai/lingsante-3.1-air-vl` — PAID
- `openrouter/inference-net/schematron-v2-small` — PAID
- `openrouter/inference-net/schematron-v2-turbo` — PAID
- `openrouter/kt/midm-k-3.0-pro` — PAID
- `openrouter/liquid/lfm-2.5-24b-a2b` — PAID
- `openrouter/liquid/lfm-3-1.7b` — PAID
- `openrouter/liquid/lfm-3-1.7b:free` — FREE (catalog)
- `openrouter/meta-llama/llama-3.1-70b-instruct` — PAID
- `openrouter/meta-llama/llama-3.1-8b-instruct` — PAID
- `openrouter/meta-llama/llama-3.2-3b-instruct` — PAID
- `openrouter/meta-llama/llama-3.3-70b-instruct` — PAID
- `openrouter/meta-llama/llama-4-maverick` — PAID
- `openrouter/meta-llama/llama-4-scout` — PAID
- `openrouter/meta-llama/llama-guard-4-12b` — PAID
- `openrouter/meta/muse-ember` — PAID
- `openrouter/meta/muse-glimmer-30b` — PAID
- `openrouter/meta/muse-spark-1.1` — PAID
- `openrouter/meta/muse-spark-1.2` — PAID
- `openrouter/meta/muse-spark-1.3` — PAID
- `openrouter/meta/muse-spark-open` — PAID
- `openrouter/meta/muse-wonder` — PAID
- `openrouter/minimax/minimax-m2.5` — PAID
- `openrouter/minimax/minimax-m2.7` — PAID
- `openrouter/minimax/minimax-m3` — PAID
- `openrouter/minimax/minimax-m3.1-flash` — PAID
- `openrouter/minimax/minimax-m4` — PAID
- `openrouter/mistralai/codestral-2508` — PAID
- `openrouter/mistralai/ministral-14b-2512` — PAID
- `openrouter/mistralai/ministral-3b-2512` — PAID
- `openrouter/mistralai/ministral-8b-2512` — PAID
- `openrouter/mistralai/mistral-large-2512` — PAID
- `openrouter/mistralai/mistral-large-4-0` — PAID
- `openrouter/mistralai/mistral-nemo` — PAID
- `openrouter/mistralai/mistral-small-24b-instruct-2501` — PAID
- `openrouter/mistralai/mistral-small-2603` — PAID
- `openrouter/mistralai/mistral-small-3.1-24b-instruct` — PAID
- `openrouter/mistralai/mistral-small-3.2-24b-instruct` — PAID
- `openrouter/mistralai/pixtral-large-2502` — PAID
- `openrouter/mistralai/voxtral-small-24b-2507` — PAID
- `openrouter/moonshotai/kimi-k2.5` — PAID
- `openrouter/moonshotai/kimi-k2.6` — PAID
- `openrouter/moonshotai/kimi-k2.7-code` — PAID
- `openrouter/moonshotai/kimi-k3` — PAID
- `openrouter/moonshotai/kimi-k3.1-pro` — PAID
- `openrouter/morph/morph-v3-fast` — PAID
- `openrouter/morph/morph-v3-large` — PAID
- `openrouter/motif-technologies/motif-3` — PAID
- `openrouter/nousresearch/hermes-4-405b` — PAID
- `openrouter/nvidia/nemotron-3-nano-30b-a3b` — PAID
- `openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` — FREE (catalog)
- `openrouter/nvidia/nemotron-3-super-120b-a12b` — PAID
- `openrouter/nvidia/nemotron-3-ultra-550b-a55b` — PAID
- `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` — FREE (catalog)
- `openrouter/nvidia/nemotron-3.5-lightning` — PAID
- `openrouter/nvidia/nemotron-3.5-lightning:free` — FREE (catalog)
- `openrouter/nvidia/nemotron-3.5-super-vl` — PAID
- `openrouter/nvidia/nemotron-3.5-super-vl:free` — FREE (catalog)
- `openrouter/openai/gpt-4.1` — PAID
- `openrouter/openai/gpt-4.1-mini` — PAID
- `openrouter/openai/gpt-4.1-nano` — PAID
- `openrouter/openai/gpt-4o` — PAID
- `openrouter/openai/gpt-4o-2024-05-13` — PAID
- `openrouter/openai/gpt-4o-2024-08-06` — PAID
- `openrouter/openai/gpt-4o-2024-11-20` — PAID
- `openrouter/openai/gpt-4o-mini` — PAID
- `openrouter/openai/gpt-4o-mini-2024-07-18` — PAID
- `openrouter/openai/gpt-5.1` — PAID
- `openrouter/openai/gpt-5.1-codex` — PAID
- `openrouter/openai/gpt-5.1-codex-max` — PAID
- `openrouter/openai/gpt-5.1-codex-mini` — PAID
- `openrouter/openai/gpt-5.2` — PAID
- `openrouter/openai/gpt-5.2-codex` — PAID
- `openrouter/openai/gpt-5.2-pro` — PAID
- `openrouter/openai/gpt-5.3-codex` — PAID
- `openrouter/openai/gpt-5.4` — PAID
- `openrouter/openai/gpt-5.4-mini` — PAID
- `openrouter/openai/gpt-5.4-nano` — PAID
- `openrouter/openai/gpt-5.4-pro` — PAID
- `openrouter/openai/gpt-5.5` — PAID
- `openrouter/openai/gpt-5.5-pro` — PAID
- `openrouter/openai/gpt-5.6-luna` — PAID
- `openrouter/openai/gpt-5.6-luna-pro` — PAID
- `openrouter/openai/gpt-5.6-sol` — PAID
- `openrouter/openai/gpt-5.6-sol-pro` — PAID
- `openrouter/openai/gpt-5.6-terra` — PAID
- `openrouter/openai/gpt-5.6-terra-pro` — PAID
- `openrouter/openai/gpt-6-astra` — PAID
- `openrouter/openai/gpt-6-astra-pro` — PAID
- `openrouter/openai/gpt-6-luna` — PAID
- `openrouter/openai/gpt-6-luna-pro` — PAID
- `openrouter/openai/gpt-6-sol` — PAID
- `openrouter/openai/gpt-6-sol-pro` — PAID
- `openrouter/openai/gpt-6.1-sol` — PAID
- `openrouter/openai/gpt-6.1-sol-pro` — PAID
- `openrouter/openai/gpt-6.1-terra` — PAID
- `openrouter/openai/gpt-6.1-terra-pro` — PAID
- `openrouter/openai/gpt-6.2-astra` — PAID
- `openrouter/openai/gpt-6.2-astra-pro` — PAID
- `openrouter/openai/gpt-6.2-sol` — PAID
- `openrouter/openai/gpt-6.2-sol-pro` — PAID
- `openrouter/openai/gpt-audio` — PAID
- `openrouter/openai/gpt-audio-mini` — PAID
- `openrouter/openai/gpt-chat-latest` — PAID
- `openrouter/openai/gpt-oss-120b` — PAID
- `openrouter/openai/gpt-oss-20b` — PAID
- `openrouter/openai/gpt-oss-safeguard-20b` — PAID
- `openrouter/openrouter/auto` — FREE (effective OpenCode catalog)
- `openrouter/openrouter/free` — FREE (catalog)
- `openrouter/openrouter/fusion` — FREE (effective OpenCode catalog)
- `openrouter/openrouter/pareto-code` — FREE (effective OpenCode catalog)
- `openrouter/particle-ai/particle-1` — PAID
- `openrouter/particle-ai/particle-1:free` — FREE (catalog)
- `openrouter/perceptron/perceptron-mk1` — PAID
- `openrouter/perceptron/perceptron-mk1.5` — PAID
- `openrouter/perplexity/sonar` — PAID
- `openrouter/perplexity/sonar-deep-research` — PAID
- `openrouter/perplexity/sonar-pro` — PAID
- `openrouter/perplexity/sonar-pro-search` — PAID
- `openrouter/perplexity/sonar-reasoning-pro` — PAID
- `openrouter/prism-ml/ternary-bonsai-2-27b` — PAID
- `openrouter/prism-ml/ternary-bonsai-2-9b` — PAID
- `openrouter/qwen/qwen-2.5-72b-instruct` — PAID
- `openrouter/qwen/qwen-2.5-coder-32b-instruct` — PAID
- `openrouter/qwen/qwen-plus` — PAID
- `openrouter/qwen/qwen2.5-vl-72b-instruct` — PAID
- `openrouter/qwen/qwen3-14b` — PAID
- `openrouter/qwen/qwen3-235b-a22b-2507` — PAID
- `openrouter/qwen/qwen3-30b-a3b` — PAID
- `openrouter/qwen/qwen3-30b-a3b-instruct-2507` — PAID
- `openrouter/qwen/qwen3-32b` — PAID
- `openrouter/qwen/qwen3-coder` — PAID
- `openrouter/qwen/qwen3-coder-30b-a3b-instruct` — PAID
- `openrouter/qwen/qwen3-coder-flash` — PAID
- `openrouter/qwen/qwen3-coder-next` — PAID
- `openrouter/qwen/qwen3-next-80b-a3b-instruct` — PAID
- `openrouter/qwen/qwen3-vl-235b-a22b-instruct` — PAID
- `openrouter/qwen/qwen3-vl-30b-a3b-instruct` — PAID
- `openrouter/qwen/qwen3-vl-8b-instruct` — PAID
- `openrouter/qwen/qwen3.5-122b-a10b` — PAID
- `openrouter/qwen/qwen3.5-27b` — PAID
- `openrouter/qwen/qwen3.5-35b-a3b` — PAID
- `openrouter/qwen/qwen3.5-397b-a17b` — PAID
- `openrouter/qwen/qwen3.5-flash-02-23` — PAID
- `openrouter/qwen/qwen3.5-plus-02-15` — PAID
- `openrouter/qwen/qwen3.5-plus-20260420` — PAID
- `openrouter/qwen/qwen3.6-27b` — PAID
- `openrouter/qwen/qwen3.6-35b-a3b` — PAID
- `openrouter/qwen/qwen3.6-flash` — PAID
- `openrouter/qwen/qwen3.6-plus` — PAID
- `openrouter/qwen/qwen3.7-flash` — PAID
- `openrouter/qwen/qwen3.7-max` — PAID
- `openrouter/qwen/qwen3.7-plus` — PAID
- `openrouter/qwen/qwen3.8-2.4t-a95b` — PAID
- `openrouter/qwen/qwen3.8-27b` — PAID
- `openrouter/qwen/qwen3.8-flash` — PAID
- `openrouter/qwen/qwen3.8-max-0902` — PAID
- `openrouter/qwen/qwen3.8-max-prime` — PAID
- `openrouter/qwen/qwen3.8-omni-flash` — PAID
- `openrouter/qwen/qwen4-35b-a3b` — PAID
- `openrouter/qwen/qwen4-max` — PAID
- `openrouter/radixark/daisyrose-27b` — PAID
- `openrouter/recursive/flint-v1.1:free` — FREE (catalog)
- `openrouter/reflection/beam-1.0-501b-a23b` — PAID
- `openrouter/rekaai/reka-edge` — PAID
- `openrouter/rekaai/reka-flash-3` — PAID
- `openrouter/relace/relace-apply-3` — PAID
- `openrouter/relace/relace-search` — PAID
- `openrouter/ricursiveai/ripple-65b-preview` — PAID
- `openrouter/sakana/fugu-max` — PAID
- `openrouter/sakana/fugu-ultra` — PAID
- `openrouter/sakana/fugu-ultra-v2` — PAID
- `openrouter/scaledown/extract` — PAID
- `openrouter/scaledown/summarize` — PAID
- `openrouter/scaledown/toolcall:free` — FREE (catalog)
- `openrouter/stealth/tinsel-alpha` — FREE (catalog)
- `openrouter/stepfun/step-3.7-flash` — PAID
- `openrouter/stepfun/step-5` — PAID
- `openrouter/tencent/hy-mt2-1.8b` — PAID
- `openrouter/tencent/hy-mt2-30b-a3b` — PAID
- `openrouter/tencent/hy-mt2-7b` — PAID
- `openrouter/tencent/hy3` — PAID
- `openrouter/tencent/hy4` — PAID
- `openrouter/tencent/hy4-flash` — PAID
- `openrouter/tencent/hy4-preview` — PAID
- `openrouter/thedrummer/cydonia-24b-v4.1` — PAID
- `openrouter/thedrummer/skyfall-36b-v2` — PAID
- `openrouter/thedrummer/unslopnemo-12b` — PAID
- `openrouter/thinkingmachines/inkling` — PAID
- `openrouter/thinkingmachines/inkling-2-mini` — PAID
- `openrouter/thinkingmachines/inkling-2-small` — PAID
- `openrouter/thinkingmachines/inkling-small` — PAID
- `openrouter/tngtech/deepseek-r1t2-chimera` — PAID
- `openrouter/upstage/solar-mini-4-5` — PAID
- `openrouter/upstage/solar-pro-4-contributor` — PAID
- `openrouter/upstage/solar-pro4` — PAID
- `openrouter/writer/palmyra-x5` — PAID
- `openrouter/x-ai/grok-4.20` — PAID
- `openrouter/x-ai/grok-4.20-multi-agent` — PAID
- `openrouter/x-ai/grok-4.3` — PAID
- `openrouter/x-ai/grok-4.5` — PAID
- `openrouter/x-ai/grok-4.6` — PAID
- `openrouter/x-ai/grok-4.7` — PAID
- `openrouter/xiaomi/mimo-v2.6-flash` — PAID
- `openrouter/xiaomi/mimo-v2.6-flash-mopd` — PAID
- `openrouter/xiaomi/mimo-v2.6-pro` — PAID
- `openrouter/xiaomi/mimo-v2.6-pro-ultraspeed` — PAID
- `openrouter/z-ai/glm-4.5-air` — PAID
- `openrouter/z-ai/glm-4.6` — PAID
- `openrouter/z-ai/glm-4.6v` — PAID
- `openrouter/z-ai/glm-4.7` — PAID
- `openrouter/z-ai/glm-4.7-flash` — PAID
- `openrouter/z-ai/glm-5` — PAID
- `openrouter/z-ai/glm-5-turbo` — PAID
- `openrouter/z-ai/glm-5.1` — PAID
- `openrouter/z-ai/glm-5.2` — PAID
- `openrouter/z-ai/glm-5.3` — PAID
- `openrouter/z-ai/glm-5.3-flash` — PAID
- `openrouter/z-ai/glm-5.3-flash:tee` — PAID
- `openrouter/z-ai/glm-5.3-flashx` — PAID
- `openrouter/z-ai/glm-5.3-flashx-legal` — PAID
- `openrouter/z-ai/glm-5.3-prime` — PAID
- `openrouter/z-ai/glm-5.4` — PAID
- `openrouter/z-ai/glm-5v-turbo` — PAID

### `numes` (10)

Authenticated live catalogue: 2 `:free` IDs with all USD rates 0. Free endpoints require verified email and have separate rate limits.

- `numes/amazon/ergo-1.0` — PAID
- `numes/amazon/ergo-1.0:free` — FREE (catalog)
- `numes/dealignai/deepseek-v4.1-flash-uncensored-fp8` — UNKNOWN
- `numes/dealignai/glm-5.3-flash-uncensored-fp8` — UNKNOWN
- `numes/dealignai/glm-5.3-uncensored-fp8` — UNKNOWN
- `numes/deepseek/deepseek-v4.1-flash` — UNKNOWN
- `numes/deepseek/deepseek-v4.1-flash:free` — FREE (catalog)
- `numes/moonshotai/kimi-k3.1-pro` — UNKNOWN
- `numes/uniboshi/kimi-k3-abliterated-v1` — UNKNOWN
- `numes/z-ai/glm-5.3` — UNKNOWN

### `google` (18)

Gemini API: two Gemma IDs have cost 0 in models.dev; other IDs are priced. Auth provider `google` is connected; free-tier quotas are account-dependent.

- `google/deep-research-max-preview-04-2026` — PAID
- `google/deep-research-preview-04-2026` — PAID
- `google/gemini-2.5-flash-lite` — PAID
- `google/gemini-3-flash-preview` — PAID
- `google/gemini-3.1-pro-preview` — PAID
- `google/gemini-3.1-pro-preview-customtools` — PAID
- `google/gemini-3.5-flash-lite` — PAID
- `google/gemini-3.6-flash` — PAID
- `google/gemini-3.8-flash` — PAID
- `google/gemini-4-carbon` — PAID
- `google/gemini-4-hydrogen` — PAID
- `google/gemini-4-neon` — PAID
- `google/gemini-flash-latest` — PAID
- `google/gemini-flash-lite-latest` — PAID
- `google/gemini-pro-latest` — PAID
- `google/gemini-robotics-er-2-preview` — PAID
- `google/gemma-4-26b-a4b-it` — FREE (catalog)
- `google/gemma-4-31b-it` — FREE (catalog)

### `kilo-free` (5)

Free gateway at https://ai-gateway.kilo.ai/api/v1. Only `particle-1` and `openrouter-free` resolve to live zero-priced upstream IDs. `beam-free`, `north-mini-code`, and `dots-3-note` point to upstream IDs absent from the live catalog; do not route to them without repairing and verifying the aliases.

- `kilo-free/beam-free` — STALE ALIAS (upstream ID missing)
- `kilo-free/dots-3-note` — STALE ALIAS (upstream ID missing)
- `kilo-free/north-mini-code` — STALE ALIAS (upstream ID missing)
- `kilo-free/openrouter-free` — FREE (live upstream; OpenCode price unknown)
- `kilo-free/particle-1` — FREE (live upstream; OpenCode price unknown)

### `cerebras` (2)

models.dev reports cost > 0 for both listed IDs; auth provider `cerebras` is connected.

- `cerebras/gpt-oss-120b` — PAID
- `cerebras/qwen-3.8-27b` — PAID

### `groq` (2)

models.dev reports cost > 0 for both enabled IDs; config disables three more. Auth provider `groq` is connected; any free tier is account/rate-limit dependent.

- `groq/openai/gpt-oss-120b` — PAID
- `groq/openai/gpt-oss-20b` — PAID

### `runcrate` (5)

Custom OpenAI-compatible provider at https://api.runcrate.ai/v1. All listed IDs are priced in models.dev; no `runcrate` auth entry (local key file only).

- `runcrate/deepseek-ai/DeepSeek-V4.1-Flash` — PAID
- `runcrate/openai/gpt-oss-120b` — PAID
- `runcrate/Qwen/Qwen3.8-Flash` — PAID
- `runcrate/zai-org/GLM-5.3` — PAID
- `runcrate/zai-org/GLM-5.3-Flash` — PAID

### `agentrouter-chat` (2)

DO NOT USE by user instruction. Same local proxy as agentrouter; chat-flavoured provider.

- `agentrouter-chat/gemini-4-carbon` — UNKNOWN
- `agentrouter-chat/gemini-4-neon` — UNKNOWN

### `agentrouter` (2)

DO NOT USE by user instruction. Local proxy at http://127.0.0.1:8788/v1; `agentrouter/gpt-6.2-sol` is the global configured default, but not this session's selected model. Do not change the global default without user approval.

- `agentrouter/deepseek-v4.1-flash` — UNKNOWN
- `agentrouter/gpt-6.2-sol` — UNKNOWN

## Official references and refresh procedure

- OpenCode: [model selection and free-model controls](https://opencode.ai/docs/models/), [Console model list and pricing](https://opencode.ai/docs/console/models), [free-model limitations](https://opencode.ai/docs/console/models#free-models), and [agents](https://opencode.ai/docs/agents/).
- NVIDIA: [live model API](https://integrate.api.nvidia.com/v1/models), [NIM FAQ](https://forums.developer.nvidia.com/t/nvidia-nim-faq/300317), and [API Trial Terms](https://assets.ngc.nvidia.com/products/api-catalog/legal/NVIDIA%20API%20Trial%20Terms%20of%20Service.pdf). Catalog zero means limited prototyping access, not production-free or unlimited inference.
- Numes: [free routes](https://numes.ai/docs/models#free-models), [fallback behaviour](https://numes.ai/docs/routing/fallbacks), and [limits](https://numes.ai/docs/api-reference/limits). The authenticated catalogue returned exactly two zero-rate `:free` IDs on this date; free routes never fall back to paid supply.
- OpenRouter: [rate limits](https://openrouter.ai/docs/api-reference/limits#rate-limits), [free variants](https://openrouter.ai/docs/guides/routing/model-variants/free), [free router](https://openrouter.ai/docs/guides/routing/routers/free-router), and [live models](https://openrouter.ai/api/v1/models). Free fallbacks must contain only free entries.
- Google: [Gemma/Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing). Gemma free-tier content may be used to improve Google products.
- Kilo: [gateway free models](https://kilo.ai/docs/gateway/models-and-providers#free-models) and [live models](https://ai-gateway.kilo.ai/api/v1/models). Prefer explicit free IDs over Auto Free for proprietary work.
- Groq: [rate limits](https://console.groq.com/docs/rate-limits) and [billing FAQs](https://console.groq.com/docs/billing-faqs). Cerebras: [free-tier FAQ](https://inference-docs.cerebras.ai/support/rate-limits) — no permanent free tier.

To refresh: inventory the effective OpenCode catalog with `opencode models` (or the live models tool), query Numes with the existing credential without printing it, and compare upstream public catalogs where available. Record the date and keep unknown prices unknown. Do not infer model quality from price, name, parameter count, or context size alone.


## User-verified preferences (2026-12-06)

Recorded from user experience in this workspace, corroborated by models.dev
catalog limits (all three catalog-free, all support tools and reasoning):

| Role | Model | Context / output | Note |
| --- | --- | --- | --- |
| Orchestration | `nvidia/moonshotai/kimi-k3.1-pro` | 1,048,576 / 65,536 | Reported as a great orchestrator. No local `nvidia` credential here; verify with `/models`. |
| Huge-context `explore` | `opencode/subq-savant-1.4-free` | 4,194,304 / 4,194,304 | Reported fast with very large context; free and connected. |
| Fast fan-out | `nvidia/minimaxai/minimax-m3.1-flash` | 262,144 / 262,144 | Reported very fast; same NVIDIA credential caveat. |

Catalog-free status is not a guarantee of account entitlement or endpoint
health; the `opencode` default picks (`hy4-flash-free`, `deepseek-v4.1-flash-free`,
`iceman-free`) remain the no-caveat fallback.
