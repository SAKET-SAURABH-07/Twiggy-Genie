# MCP compatibility spike (Phase 0)

> **Historical record** of the first MCP compatibility check (9 tools). The final check with 13 tools, on 22 December 2026,
> passed with MCP Inspector CLI, `mcp-remote` (the Claude Desktop bridge), the official SDK v1 and v2 clients and the Vercel AI SDK, all locally.
> A public deployment has still not been checked.

Run date: 22 December 2026. **Status: INCOMPLETE.** No HTTPS deployment, and check 5 not run.

## Environment
| Item | Result |
| --- | --- |
| OS | Ubuntu 24.04.5 sandbox |
| Node / npm | 24.23.0 used (installed from npm; the sandbox default was 22.24.0) / 10.9.9 |
| Docker | not installed; `Dockerfile` never built |
| Deployment CLI or credentials | none found |
| Source workspace | dataset archive only; no prior code or git history |

## The six checks (all local, plain HTTP on 127.0.0.1)
| # | Check | Result | Negotiated / notes |
| --- | --- | --- | --- |
| 1 | Inspector 2.18.0 (CLI) lists and calls `whoami`; no token gives 401 | PASS locally | Used 2025-11-25 by default. Without a token it tries OAuth and reports `auth_required`; the 401 itself was asserted with a direct request. Web UI not tested |
| 2 | `@modelcontextprotocol/client` 2.5.0, 2026-07-28 | PASS locally | Pinned mode. The client **defaults to `legacy`**, so negotiation must be set explicitly |
| 3 | `@modelcontextprotocol/sdk` 1.32.2 | PASS locally | 2025-11-25. Its optional GET gets 405 and it carries on |
| 4 | `@ai-sdk/mcp` 2.0.111 with `ai` 7.1.2 | PASS locally | Used 2026-07-28 (`server/discover`) with no extra setting. No LLM involved |
| 5 | External assistant calls `whoami` | **NOT RUN** | See below |
| 6 | Two tokens give two users; foreign Origin gets 403 | PASS locally | Also: `null`, malformed and lookalike origins; identity unaffected by arguments |

Command: `npm test` (13 tests, 13 passed). Sanity check: disabling auth made 3 tests fail; disabling the Origin check made 2 fail.

## Check 5: partial evidence only, not a pass
- Claude Code 2.1.340: `claude mcp add --transport http ... --header` then `claude mcp list` reported **Connected** (local URL). It was not logged in, so no tool call was made.
- `mcp-remote` 0.18.1 (`--transport http-only --header`): a scripted stdio client listed and called `whoami` through it. This tests the bridge, not an assistant.
- Claude.ai custom connector: not attempted; needs a public HTTPS URL and an account with request headers. Anthropic's pages disagree on availability: https://claude.com/docs/connectors/custom calls it a limited beta, https://claude.com/docs/connectors/custom/add-unlisted lists it on all plans.
- Whether hosted Claude sends an `Origin` header is unknown. If it does and gets 403, add that origin to `ALLOWED_ORIGINS`.

## Still unverified
- TLS, proxy behaviour and cold starts on a real host.
- The container image, including the `node:24.23.0-slim` tag.
- SDK error messages for bad tool names or arguments may repeat input (not tested; matters in Phase 4, plan Part 7).

## Differences from or additions to the plan
- Origin check uses the SDK's `validateOriginHeader` with a fixed 403 body, because the SDK's own message repeats the header value (read in its source).
- Not pinned by the plan: `@hono/node-server` 2.1.11 (needed to serve Hono on Node), `typescript` 5.9.3, `tsx` 4.23.15, `@types/node` 24.19.5, `@modelcontextprotocol/sdk` 1.32.2 (check 3).
- Env vars not in the plan: `AUTH_TOKENS` (temporary stand-in for the `auth_tokens` table until there is a database) and `HOST`.
- The plan has deployment in Phase 0 but `DATABASE_URL` and the other variables belong to later phases; only `PORT`, `ALLOWED_ORIGINS`, `AUTH_TOKENS` are required now.

## To finish Phase 0
1. Deploy the `Dockerfile` to an HTTPS host with `AUTH_TOKENS`, `ALLOWED_ORIGINS` (`PORT`, `HOST` are preset).
2. Re-run checks 1 and 6 against the public URL; record them here.
3. Check 5, either:
   - `claude mcp add --transport http twiggy https://HOST/mcp --header "Authorization: Bearer TOKEN"`, then in a logged-in session ask it to call `whoami`; or
   - add a Claude.ai custom connector with request header `authorization: Bearer TOKEN` and ask for `whoami`.

| Field | Value |
| --- | --- |
| Public URL | |
| Check 1 over HTTPS | |
| Check 5 client and version | |
| Check 5 returned `user_id` | |
| Check 6 over HTTPS | |

## Render deployment attempt, 22 December 2026

**Not deployed. There is no public URL.** From the sandbox, `api.render.com` and `dashboard.render.com` gave no response, and it holds no Render, GitHub or Claude Code credentials.

| Requested | Result |
| --- | --- |
| Git author changed to the owner's identity | NOT DONE: no email available; command below |
| Deploy to Render free Docker web service | NOT DONE |
| Verify public HTTPS `/mcp` | NOT RUN |
| Check 1 over HTTPS | NOT RUN |
| Check 6 over HTTPS | NOT RUN |
| Check 5, logged-in Claude Code calls `whoami` | NOT RUN |

Done locally (none of this is HTTPS or Render evidence):

- Ran the Dockerfile's steps in clean directories without Docker (`npm ci`, build, `npm ci --omit=dev`), then started the output with `HOST=0.0.0.0 PORT=10000 NODE_ENV=production`.
- `scripts/check-remote.mjs --allow-http` against it at 04:49 UTC: all six assertions for checks 1 and 6 passed; with a wrong token A, two assertions failed as expected.
- `SIGTERM` exits with code 0. `AUTH_TOKENS` wrapped in quotes stops startup (`Invalid AUTH_TOKENS`), so paste it into Render without quotes.
- `npm test`: 13 of 13 passed. Ignore files now cover `.env*` and `.mcp.json`.
- The Docker image itself has still never been built.

### Manual steps
1. Set the author on all commits:
   `git config user.name "Saket Saurabh" && git config user.email "YOUR_EMAIL" && git rebase --root --exec "git commit --amend --no-edit --reset-author"`
   Verify: `git log --format='%an <%ae> | %cn <%ce>'`
2. Push to a new GitHub repository (private is fine).
3. `npm ci && node --import tsx scripts/phase0-tokens.ts` (tokens expire in 7 days).
4. Render: New > Blueprint > the repository. Enter `AUTH_TOKENS` as printed, and `ALLOWED_ORIGINS` as `https://twiggy-genie-phase0.onrender.com`. If Render assigns a different URL, update it. Confirm the plan shows Free.
5. `node --env-file=.env.phase0.local scripts/check-remote.mjs https://HOST/mcp`
6. In a logged-in Claude Code session (bash):
   ```bash
   set -a; . ./.env.phase0.local; set +a
   claude mcp add --transport http twiggy https://HOST/mcp --header "Authorization: Bearer $TOKEN_A"
   claude mcp list
   claude -p "Call the whoami tool on the twiggy server and show its raw result" --allowedTools mcp__twiggy__whoami
   claude --version
   claude mcp remove twiggy
   ```
   Pass only if a real tool call returns `phase0-alice`. Keep the default (local) scope so the token is not written into the repository.

A free service sleeps after 15 idle minutes and takes about a minute to wake (https://render.com/docs/free). Send a request first if Claude Code times out.

## Stage 1.5 Docker runtime verification (22 December 2026)

The image was built locally with Docker Desktop (Docker 29.10.1, Buildx 0.39.0) after the runtime stage was given the `drizzle/` migrations and the two `data/source/twiggy_genie_v1/*.json` files resolved by `dist/db/paths.js`. Verified inside the image as user `node`: `loadDataset()` returns 120 restaurants and 3,000 dishes, both migrations and `meta/_journal.json` are readable, the server listens and returns 401 without a bearer token, and SIGTERM exits with code 0. This is local image verification only; no public HTTPS deployment or check 5 was performed.
