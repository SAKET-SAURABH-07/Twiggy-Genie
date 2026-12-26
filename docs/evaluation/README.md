# Recorded evaluation output

| File | What it is |
| --- | --- |
| `2026-12-24-run-1.json` | Live, all intents and 18 scenarios, before the last fixes: 39 of 40 (I26 failed) |
| `2026-12-24-run-2.json` | Live, all intents and 20 scenarios, after fixing I26: 39 of 40 (I3 failed) |
| `2026-12-24-run-3-final-code.json` | Live, all intents and 20 scenarios, final code: 40 of 40 |
| `2026-12-24-outside-agent-before-last-fixes.txt` | Outside assistant over MCP, same code as run 2: 13 of 15; Sarvam's rate limit stopped tasks 11 and 12, which passed when run again |
| `2026-12-24-outside-agent-final-code.txt` | Outside assistant over MCP, final code: 15 of 15 |
| `2026-12-25-scenarios.json`, `2026-12-25-intents-1-20.json`, `2026-12-25-intents-21-40.json` | Live, all intents and 20 scenarios, new look and chat fixes: 40 of 40 and 20 of 20. Three parts run at once |
| `2026-12-25-outside-agent.txt` | Outside assistant over MCP, same day: 13 of 15; Sarvam's rate limit stopped tasks 5 and 6, which passed when run again |
| `2026-12-25-final-scenarios.json`, `2026-12-25-final-intents-1-20.json`, `2026-12-25-final-intents-21-40.json` | Live, all intents and 20 scenarios, with the allergy choice and the fixes from trying to break Genie: 40 of 40 and 20 of 20. One wording rule was narrowed afterwards |
| `2026-12-26-final-run.json` | Live, all intents and 20 scenarios, final check: 40 of 40 and 20 of 20, no violations |
| `2026-12-25-final-outside-agent.txt` | Outside assistant over MCP, same evening: 14 of 15; the rate limit stopped task 13, which then passed 3 of 4 repeats |
| `live-run-1` to `3`, `guards.json`, `outside-agent-run-1` to `3` | 22 December, before the safety pass, with 15 scenarios |

All live runs used Sarvam `sarvam-105b` on a throwaway database. No run was left out because of its result.
