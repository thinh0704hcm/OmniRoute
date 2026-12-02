---
title: "Providers — ChatGPT Web (Codex)"
version: 3.8.51
lastUpdated: 2026-08-31
---

# Providers — ChatGPT Web (Codex)

`chatgpt-web-codex` (alias `cgpt-codex`) bridges Codex Responses turns through an
authenticated ChatGPT browser session. It is independent from the retired common
`chatgpt-web` provider and uses the MIT-noticed implementation under
`open-sse/vendor/codex-chatgpt-web/`, refreshed through upstream v4.0.7 commit
`b59d7dc51b84fb1f465ff1d00f5207f3b2b4a494`.

## Common provider retirement

The former common provider IDs `chatgpt-web` and `cgpt-web` no longer ship because the
provenance of their pre-key/proof-of-work implementation could not be cleared. Explicit
requests to either ID, including slash-prefixed model IDs and persisted aliases, fail
closed with HTTP `410` and code **PROVIDER_RETIRED** before any upstream request.

Migration `168_retire_chatgpt_web.sql` tombstones matching provider connections and
invalidates their active session leases. It preserves connection history and API-key
allowlists; it does not add replacement access to an allowlist. The Codex provider and
its connections are not matched by this retirement.

## Dashboard setup

1. Set `STORAGE_ENCRYPTION_KEY` in the OmniRoute service environment for encrypted
   account credentials. For automated login, use the connection credential field with
   `login:{"account":"user@example.com","password":"…","totpSeed":"…"}`. Use the account's
   OpenAI email/password and Base32 authenticator seed. OmniRoute signs in when it needs
   a browser session and keeps that session in memory.
2. To use an existing browser session, paste the full Cookie header or configure the
   internal Chrome connection described below.
3. Run **Check** and save the connection. The browser check records the available model
   controls. Revalidate after changing accounts or plans. A new capability probe is
   also run when OmniRoute encounters a browser state verified by an older probe.

Gemini Web Task uses the same `login:` credential format with its Google account.
OmniRoute opens separate tabs in the managed browser for inference and quota checks.
For existing Gemini Web Task connections with a `sess:` credential, replace it
with the account login on the existing connection. Set `STORAGE_ENCRYPTION_KEY`
and verify the connection from the OmniRoute host. Its connection ID stays the
same when you update the credential.

Codex Web uses the same text tool protocol as Gemini Web Task. OmniRoute passes the
current catalog to ChatGPT and converts valid replies into Responses tool calls.
Codex runs the calls under its own sandbox and approval policy, and sends the results
on the next request. Calls are bound to the tools offered on that request, and tool-mode
answers are buffered through validation. Plain chat uses its usual text stream.
Gemini Web Task streams plain text from the active response as it renders. Tool calls
are emitted after validating the completed reply against the current request.

This path uses the ChatGPT account's browser session and model access. You can run it
on personal accounts, including Plus. A Platform key, Tunnel ID, and ChatGPT plugin
are only relevant to older MCP-based deployments.

## Models and combos

OmniRoute opens **Codex** from the signed-in ChatGPT sidebar and checks for the Codex
composer. **Import from /models** reads enabled model choices for that connection
and records the efforts the same picker exposes. An entry appears as
`cgpt-codex/<model-id>` and uses the Responses wire protocol. OmniRoute confirms
the selected model and any requested effort in the browser before sending input.
Old model aliases remain usable when they resolve to a single compatible model in
the live catalog. Account entitlements come from the picker.

Add a model to a combo like any other model. The Codex app sends the combo name as
`model` to `/v1/responses`.

## Plan and quota

The Codex Web usage fetcher opens the account's **Settings → Usage** overview in
its own signed-in browser context. It reads the displayed plan, remaining
percentages, relative resets, and credit balance. An absent window stays unknown.

The 5-hour and weekly limits are shared with the products listed on the Usage
page. The `codex` OAuth provider has its own JSON API integration. It uses the
first-party Codex backend API with the OAuth connection's workspace binding.
Codex Web uses the browser's Usage overview.

Gemini Web Task opens Gemini's **Settings → Usage Limits** panel in a separate
tab. OmniRoute records displayed plan labels, usage percentages, and reset
countdowns. A missing percentage or reset time stays unknown. Chat token usage
and cached-token counts come from explicit data in the generation response when
the provider includes it.

## Conversation continuity

Codex Web reopens the previously observed ChatGPT conversation when the Codex thread,
connection, model mode, and replay history match. Gemini Web Task does the same for
the tracked OmniRoute conversation and verified Gemini model mode. In each case,
OmniRoute sends new input and tool results to the existing upstream conversation.
Edited history, competing branches, an expired local mapping, or an unavailable
upstream thread cause a fresh conversation with the supplied history.

The browser providers use regular chats for continuations. They can appear in the
provider account's conversation history and follow its retention settings. OmniRoute
stores a bounded set of thread URLs and transcript hashes for up to 24 hours per
completed turn. Send a distinct `X-OmniRoute-Session-Id` per Gemini Task chat and
reuse that ID on its follow-up requests.
Reusing the upstream thread preserves context and gives the upstream provider the
opportunity to reuse its cache. Upstream cached-token counts and quota data require
explicit provider metadata.

The native Codex route requires a Responses request and matching Codex thread and turn
identities. API clients must treat the terminal SSE event as authoritative. With
`codex exec --json`, verify `turn.completed` and check for `turn.failed` or `error`
events as well as the exit status. Server logs include a sanitized diagnostic with a
trace ID for failed Codex Web turns.

## Displayless VPS and Docker

Codex Web and Gemini Web Task use Patchright. For npm, systemd, and PM2 installs,
run `npx patchright install chromium --no-shell` under the OmniRoute service user.
Codex Web also detects common system Chrome paths or uses
`CHATGPT_WEB_CODEX_CHROME_PATH` when set. Automated account login and local Codex
Web turns use a headed browser. Install Xvfb on displayless Linux hosts so OmniRoute
can start a private display. Docker's `runner-web` and CLI images install both
Patchright Chromium and Xvfb. The shipped Codex executable is
`/usr/bin/patchright-chromium`. To use it after upgrading, remove any old
`CHATGPT_WEB_CODEX_CHROME_PATH` override and saved connection executable path
that point into a revision-specific Chromium download directory.

The Docker `web` profile starts `chatgpt-web-codex-browser` on the internal Compose
network. The sidecar runs headed Chrome inside Xvfb, so no physical display is required. Its CDP
port is not published on the host. The protected browser profile volume is separate from the
OmniRoute data volume, and the browser receives enough shared memory. The internal CDP proxy
listens only on port `9223` inside the Compose network; Chrome remains bound to loopback in the
sidecar.

## Interactive recovery

The automated Docker path has no host-visible window, but Chrome itself is headed inside the
private Xvfb display. When ChatGPT requires an interactive sign-in or challenge, the existing VNC
browser infrastructure can be used for recovery. Browser UI and CDP must remain reachable only
over loopback, an authenticated management connection, or an SSH tunnel; noVNC stays disabled
during normal operation.

## WebSocket fallback

When a combo contains ChatGPT Web (Codex), the Responses WebSocket bridge requests the
HTTP/SSE fallback before connecting upstream. The transfer then goes through
`/v1/responses`.

## Verification

The following command runs the focused provider tests.

```bash
node --import tsx/esm --test \
  tests/unit/chatgpt-web-codex-picker.test.ts \
  tests/unit/chatgpt-web-codex-text-transport.test.ts \
  tests/unit/chatgpt-web-codex.test.ts \
  tests/unit/chatgpt-web-codex-turn-pin.test.ts \
  tests/unit/chatgpt-web-environment-double-unescape.test.ts
```

For a live comparison, use the same account where possible and record the actual
model, effort, provider mode, final SSE event, and tool calls per case.

| Case                     | Evidence to capture                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery and account    | Compare enabled models and efforts against the signed-in picker. Compare plan, five-hour and weekly percentages, resets, and credits against Usage.            |
| Plain and streamed turns | Run one of each and confirm that text and a completed terminal event arrive. Check terminal errors independently of the Codex process's exit code.             |
| Local tools              | Run function, namespaced, parallel, and applicable freeform calls on a disposable workspace. Capture the call, client approval, tool result, and final answer. |
| Conversation lifecycle   | Run a long conversation, trigger compaction, reconnect a stream, and verify continuation after restart or reauthentication.                                    |
| Concurrency and failure  | Run five independent chats on one account. Verify thread isolation, abort/retry behavior, and a rate-limit response without repeating a submitted tool call.   |

Use the completed Codex Web run as the behavioral reference for Gemini Web Task.
Compare Gemini's own picker and any reported limits. Exact quota figures remain
unknown when the Gemini web surface omits them.

Retirement regression tests include

- `tests/unit/chatgpt-web-retirement.test.ts`
- `tests/unit/chatgpt-web-runtime-block.test.ts`
- `tests/unit/chatgpt-web-image-handler-retirement.test.ts`
- `tests/unit/chatgpt-web-source-retirement.test.ts`
- `tests/unit/migration-168-retire-chatgpt-web.test.ts`
