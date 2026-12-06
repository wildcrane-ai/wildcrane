# DSH runtime

Install the standalone bridge with `npm install -g @openma/deepseek-harness-acp`.
Bridge 0.4.43 and later acquire their own DSH runtime unless you select a host with
`--dsh-path`. Bridge 0.4.14 uses a compatible local DSH installation.

With **Use existing DSH settings**, model discovery, connection tests, and sessions use
the Runner computer's DSH home and credentials. WildCrane ignores a previously saved
`apiKey` for this provider. When the loaded DSH needs a different credential format,
WildCrane supplies a private temporary copy for that process. Custom endpoints use an
isolated DSH home and their own `endpointApiKey`. They use Chat Completions on both bridge
versions, including when a newer standalone runtime uses Messages for its native DeepSeek route.

Runner discovers models and reasoning levels from the locally configured DSH ACP bridge.
It opens a temporary session, reads the available options for each model, and closes the
session without submitting a prompt. The shared model refresh keeps the last successful
catalog when discovery fails. Runner also loads that catalog from its local cache after a restart.
Until discovery succeeds, Runner offers the built-in DeepSeek model IDs.

- `POST /v1/runner` accepts optional `runtimes[].models[].reasoning: { value: string, label: string }[]`
  for the choices of each advertised DSH model. The `reasoning` setting declaration carries
  the choices for the default model.
- `GET /v1/runtimes` returns these values in `models.dsh[].reasoning` and in the `reasoning`
  entry of `connector_settings.dsh`. Current Runners declare no secret for the `local` provider.
- `POST /v1/runtimes` and `PATCH /v1/runtimes/{id}` accept `settings.reasoning: string` for
  DSH. An empty value uses the agent default. On both new and resumed sessions, Runner applies
  the saved value after model selection and before the prompt when the session offers that value.
  The run logs a fallback when the session cannot apply the requested effort.

## Turns

DSH uses inline ACP images when the bridge advertises support. If support is unavailable
or the bridge rejects inline input before accepting the prompt, WildCrane supplies
attachment paths. A text-only model may be unable to interpret the images at those paths.

WildCrane configures the system prompt and permission mode at launch and disables
DSH's internal request retries. Rate limits end the run immediately. Quota and authentication
failures, including missing keys, pause automatic retries until the user can act.

## Run costs

DSH Runtime settings `inputRate`, `outputRate`, `cacheReadRate`, and `cacheWriteRate`
take nonnegative decimal strings in USD per million tokens. Set both input and output
rates to enable a custom estimate. Blank cache rates use the input rate. These settings
work with either provider and can be set through the Runtime editor, `akb raw agent set`,
or the `settings` object in `POST /v1/runtimes` and `PATCH /v1/runtimes/{id}`.

DSH uses the first available source in this order: a Runtime estimate from the prompt's
token counts, an upstream USD amount with any preceding session total subtracted, and a
[DeepSeek public rate estimate](https://api-docs.deepseek.com/quick_start/pricing/). WildCrane
uses public peak rates for known models on the explicitly configured official HTTPS endpoint
(`https://api.deepseek.com` or `/v1`). DSH reports aggregate prompt usage, so the times of
individual requests and any off-peak discounts are unavailable. Runs using local DSH settings
or added bundles can still use custom rates or reported USD.

An estimate with missing token counts is marked incomplete. A zero amount is reported
when known. When no source can price the turn, the amount is omitted.
