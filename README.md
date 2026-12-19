# omp-fireworks-nexus

A [Fireworks Nexus](https://docs.fireworks.ai/nexus) provider for [Oh My Pi](https://github.com/can1357/oh-my-pi).

Select `fireworks-nexus/deepseek-v4p1-flash-1214-ultrafast` for speed,
`fireworks-nexus/deepseek-v4p1-flash-1214` for lower cost, or `fireworks-nexus/auto`
for routing. Replace old `nexus` and `firerouter` aliases with `auto`.
Pinned responses must confirm the requested ID at completion. A mismatch or
missing ID fails the turn; streamed text may already be visible. No Auto retry.

Use `/nexus-refresh` then restart OMP to update the bundled coding catalog.
The last successful list lives in `~/.cache/omp-fireworks-nexus/coding.json`.
Standard, fast and ultrafast entries are candidates, not proof of access.
Use a Nexus key, not a PAYG key.

omp 19.4 does not ship a Nexus provider, so this extension registers one. It adds
four things over a bare `models.yml` entry:

| Change | Why |
|---|---|
| Gzip request bodies | Fireworks inflates `gzip` and rejects `br`/`zstd` with `400 Unable to parse request body as JSON`. Transcript bodies shrink ~5–15×; a refusal is replayed once plain and compression is then off for the process. |
| `upstreamModel` capture | The served backend is named only in the response body (`chunk.model`), which the OpenAI adapter drops. The extension records it, so `/stats` shows `routed models`. |
| Real per-turn cost | The router is priced per served backend, so the model table is `$0` and omp otherwise reports $0. Fireworks' `usage.cost` is written to the turn's cost. |
| Plan usage meter | `omp usage` shows the Nexus plan. Fireworks reports the included-usage percentage for the plan period and the rolling five-hour window through an undocumented endpoint; without a reader the plan is invisible to omp and to usage-based credential ranking. |

After a reply finishes, the status line shows the last confirmed route, e.g.
`Nexus Auto → DeepSeek V4.1 Flash`. It stays visible through tool calls and user
messages. A change in backend ID triggers one informational notice; the first
reply is silent. Switching sessions, a reply from another provider, or missing
route metadata clears the indicator. `/stats` retains the original backend ID.

## Install

```sh
omp plugin install 'git+https://github.com/ericjuta/omp-fireworks-nexus.git#v0.4.0'
```

Or from a checkout: `omp plugin link /path/to/omp-fireworks-nexus`.

## Key

This package holds no credential. The provider's `apiKey` is a command resolved at
request time, so the key can come from an environment variable or 1Password.

Either set the key directly:

```sh
export FIREWORKS_NEXUS_API_KEY=fw_...
```

or point at a 1Password item, optionally with a service-account token file:

```sh
export FIREWORKS_NEXUS_KEY_OP_REF='op://Private/Fireworks Nexus/credential'
export FIREWORKS_NEXUS_OP_TOKEN_FILE="$HOME/.config/op/service-account-token"
```

Put those in `~/.omp/agent/.env` to make them apply to every omp session. The
extension passes the token through the environment of `op read`, so neither the
token nor the key appears in omp output or session files.

Then pick a model:

```sh
omp models ls fireworks-nexus
omp -p --model fireworks-nexus/auto 'Reply with exactly: pong'
```

Open sessions need `/reload` (or a restart) to see the provider.

## Plan usage

```sh
omp usage --provider fireworks-nexus
```

Reads `GET /v1/accounts/<acct>/users/<user>/nexusPlanUsage` with the same key,
after resolving the account and user through `/v1/accounts` and
`/v1/accounts/<acct>/users`. The response carries only percentages — no dollars,
no absolute allowance:

| Window | Meaning |
|---|---|
| `Nexus 5 Hour` | Rolling five-hour included usage; resets when the window rolls. |
| `Nexus Plan Period` | The whole plan period (Pro: `nexusPlans.currentPeriodStartTime` → `currentPeriodEndTime`). |

`overageStatus: OVERAGE_STATUS_DISABLED` means there is no paid overage: at
100 % Fireworks pauses turns until the window resets. Cross-check actual spend
with `omp stats` — Fireworks bills the served backend, and the plan meter does
not expose a currency amount.

## Development

```sh
bun install
bun run check   # tsc --noEmit && bun test
```

## Licence

MIT. The gzip wrapper and the response tap are adapted from the request
compression in [charmbracelet/pi-hyper-provider](https://github.com/charmbracelet/pi-hyper-provider)
(MIT, Copyright (c) Charmbracelet, Inc.), rewritten for Fireworks' gzip-only
support.
