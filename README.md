<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

oppi is a Pi extension (`extension/oppi.ts`) that rebuilds Pi's four default tools from findings in the Harness
Leaderboard trajectories. This fork is adapted for daily use on macOS with Pi 1.10.0.

## Fork changes

- **Pi's system prompt stays.** This fork has no `before_agent_start` override. `APPEND_SYSTEM.md` (personality
  and voice), skills, `AGENTS.md` context files, the Pi docs block, the model line and every other extension
  tool remain. The four tool overrides carry their own `promptSnippet` and `promptGuidelines`, so the oppi
  usage hints still reach the model.
- **macOS timeout behavior.** SIGINT goes to the process group, and background jobs ignore it. On Linux,
  `/proc` identifies those jobs and only the foreground gets SIGKILL. macOS does not expose ignored signals
  through `ps`, so after the grace period only the shell gets SIGKILL. Foreground commands that ignore SIGINT
  can keep running after a timeout on macOS.
- **Tested against Pi 1.10.0.** `python3 tests/local_e2e.py` runs the mock model against the local `pi` and
  checks the prompt layers, background jobs, timeout, truncation, edit results, aliases and image names.

Install for the current user:

```bash
pi install /Users/nmilian/Projects/oppi
```

Try it for one run without saving:

```bash
pi -e /Users/nmilian/Projects/oppi/extension/oppi.ts
```

The upstream notes below describe where the tool changes come from. Rows that mention a replaced prompt apply
only to upstream; this fork moves those instructions into the tools' `promptGuidelines`.

## What changes, and why

| finding (leaderboard trajectories) | Pi 1.2.0 | oppi |
|---|---|---|
| Harnesses that kill background processes fail service tasks: openclaw passes 0–6% vs 45–87% for other harnesses; deepseek-harness `nohup` 2/49 vs `setsid` 19/20 | On timeout, kills the whole process group, background jobs included. A server started with `&` and no redirect dies of SIGPIPE once the call returns (tests: `bg_server_no_redirect`, `timeout_keeps_bg`) | Output goes to a file, not a pipe. On timeout, SIGINT goes to the group, which background jobs ignore, then only what is left of the foreground gets SIGKILL. Servers survive in both tests |
| Commands with no time limit eat the budget: one pi `tesseract` call used 1,641 of 1,800 s | No default timeout | 300 s default (`OPPI_BASH_TIMEOUT`), stated in the tool description and the prompt. On timeout the result says what happened and how to get more time or use the background |
| Truncation side matters: last error in the tail in 66% of long outputs, first error in the head in 33% | Keeps only the last 2,000 lines / 50 KB | Keeps 1/3 head and 2/3 tail of 12,000 chars, cut on line boundaries. The marker gives counts, the saved full-output path, and `grep -n` / `sed -n` hints |
| Progress bars waste tokens | Every `\r` frame is kept | Each line keeps only the text after its last `\r` |
| Images without filenames make the model guess which image is which | `Read image file [image/png]` | `Image /app/chart.png [image/png]` |
| A bare "success" after an edit leads to re-reads (15–27% vs 9–12% when a diff is returned) | `Successfully replaced 2 block(s) in m.py.` | The changed lines with line numbers (pi's own diff, capped at 3,000 chars) |
| Multi-edit saves calls (pi and openclaw ≈1.6 edits per call) | `edits[]` | Kept, with a shorter schema and a prompt line asking for one call per file |
| Silent or vague argument errors (qwen-code `read_file {"path"}` → `""`) | Rejects `file_path`, `cmd`, `old_string`, `timeoutSeconds` (ignored silently) | Accepts these aliases. A missing argument is reported with every parameter the tool takes |
| Fixed overhead per call drives cost (pi 2.0k tokens vs 5.6–21.8k) | System prompt + tools ≈ 1,480 tokens (includes a Pi-documentation block) | ≈ 820 tokens |
| Instructions that override the task (kimi-code's date reminder) | — | The prompt says to prefer the task's own facts (dates, versions, paths, data). No date injection, no web tools |
| Persona chatter or questions to a user who isn't there | — | "No one will answer questions: work until the task is fully done, verify, then summarise." |
| Tools the model doesn't have (codex `apply_patch`) | Prompt says "you may have access to other custom tools" | The prompt lists exactly the four tools |
| Streamed tool updates can blow the sandbox's 64 MiB output cap (the leaderboard's oh-my-pi note) | `tool_execution_update` events on every output chunk | No streamed updates |

### v2 (0.2.0): fewer turns and less resent context

From a second pass over oppi's own leaderboard runs. On the same tasks (DeepSeek-V4.1-Flash and GLM-5.3-Flash, both
efforts) oppi cost about what Pi does on deep-swe but 19–31% more on terminal-bench, from more turns and longer
contexts: each turn resends the whole history.

| finding (oppi 0.1.0 trajectories) | oppi 0.2.0 |
|---|---|
| The prompt sent long jobs to the background (`nohup`), and tests and builds went there too, several times more often than with other harnesses: extra polling turns and misread empty logs | Tests and builds run in the foreground with a larger timeout; only servers and daemons go in the background |
| More `cat`/`sed` reads per trial than Pi, whose prompt steers reads to its read tool | The prompt asks for the read tool and whole sections rather than many small slices |
| About one tool call per model call: every independent read or search is its own turn | The prompt asks for independent calls in one response (Pi runs them in parallel) |
| Edit results carried Pi's whole diff (removed lines, which are the model's own oldText, plus 4 context lines), resent on every later turn | The new lines with new-file line numbers and one context line, capped at 800 chars (`OPPI_EDIT_SNIPPET_CHARS`) |
| Edits failed more often than with other harnesses, mostly on indentation; Pi names only the first missing edit, and each failure cost a few calls | Every missing edit is named, with the closest lines in the file and their line numbers, and the error says the file is unchanged |
| Stated requirements missed in near-miss trials (passing most but not all tests) | The prompt asks to reread the task and check every stated requirement before finishing |
| `git commit` failed often with "Author identity unknown" | When git has no identity, shell commands get a fallback one (`oppi <oppi@localhost>`) through a global config file that includes the real ones, so any configured identity still wins |
| Old long tool outputs are a large share of the resent context in long trials | Optional pruning, off by default: old outputs over 4,000 chars become a note with the path of the full text, in steps so the prompt cache holds between them (`OPPI_PRUNE_AT_TOKENS`, `OPPI_PRUNE_STEP_TOKENS`, `OPPI_PRUNE_MIN_CHARS`, `OPPI_PRUNE_KEEP_RECENT`). Replayed on the trajectories it saves about 11% of input cost where cached input is 5x cheaper (GLM-5.3-Flash) and costs about 3% more where it is 33x cheaper (DeepSeek-V4.1-Flash), so it is left to the user |

Kept from Pi: reasoning replay (never dropped), sessions and compaction, the read tool's limits and its
text-only notice (`[Current model does not support images…]`), and the edit matching and errors.

## Use

This fork is a Pi package (`package.json`, `pi.extensions`). Pi provides its own `peerDependencies`.

```bash
pi install /Users/nmilian/Projects/oppi            # add to ~/.pi/agent/settings.json
pi -e /Users/nmilian/Projects/oppi/extension/oppi.ts   # one run, nothing saved
```

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds, default 300), `OPPI_MAX_OUTPUT_CHARS` (default 12000),
`OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`), `OPPI_EDIT_SNIPPET_CHARS` (default 800), and the pruning settings above
(`OPPI_PRUNE_AT_TOKENS`, default 0: off; suggested 60000 with `OPPI_PRUNE_STEP_TOKENS=100000`).

### Harbor

```bash
PYTHONPATH=/path/to/oppi harbor run --agent-import-path oppi_harbor:Oppi -m openai/<model> \
  --ak model_api=openai-completions --ae OPENAI_BASE_URL=... --ae OPENAI_API_KEY=... -p <tasks>
```

`oppi_harbor:Oppi` is Harbor's Pi adapter with the lockfile install and the extension.
`oppi_harbor:PiLocked` is the same install without the extension, the baseline used in the tests.
`HLB_CONTEXT_WINDOW`, `HLB_MAX_OUTPUT_TOKENS` and `HLB_INPUT_MODALITIES` (agent env) set the model entry,
as on the leaderboard.

### Harness Leaderboard

`integrations/hlb/oppi.patch` registers oppi as a hidden harness (`released: false`):
- `hlb/data/oppi.ts`: the extension.
- `HFOppi` in `hlb/harbor_ext/agents.py`: `HFPi`, plus the upload and `--extension`.
- `"oppi": _pi` in `hlb/wiring.py`.
- Entries in `harnesses.json` and `harness_settings.json`, the regenerated `docs/harness-settings.md`, and oppi added to the harness tests.

The leaderboard's own tests pass with the patch applied. See `integrations/hlb/README.md`.

## Tests

- `tests/local_e2e.py`: runs the local `pi` (1.10.0) with this extension against `tests/mock_llm.py` and checks
  the prompt layers, background jobs, timeout, truncation, edit results, aliases and image names.
- `tests/scenarios.py`: upstream comparison; drives the same scripted tool calls through pi and oppi in a Linux
  container (`tests/docker/Dockerfile`, Pi from the lock).
- `tests/harbor/`: Harbor job configs for pi vs oppi on TB-Lite tasks against a local model, plus results.
