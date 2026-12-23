# Tirion audit-path fix: evidence note

This directory records a separate run made after the hackathon submission, on 22 December 2026 (AEDT), on an isolated git worktree at branch `nightshift/tirion-audit-path` (base `31e960a`). That run did not change `main`. Pull request #1 later merged this branch into `main` on 23 December 2026.

## What changed

One line in `crew/src/nightshift.ts` (line 210). The periodic read-only audit prompt referred to `target/src/ledger.ts`, which does not exist in this repository. It now refers to `crew/src/ledger.ts`. See `tirion-change.diff`.

The edit was written by Tirion's own `apply_patch` tool in session `sess_9b2b3831be39fd16`, completed at 2026-12-22 22:59:11 AEDT (session trace: `apply_patch` status `success`, `M nightshift.ts +1 -1 (line 210)`). No person edited that line afterwards. The first commit on this branch contains only that change.

## Important caveat: a local adapter was required

Stock headless Tirion 0.5.0.983 with local Ollama `qwen2.5-coder:7b` did **not** make this change.

- Attempt A, stock headless Tirion, session `sess_aa2c37d6761a2a52`, 22:26:41 to 22:35:57 AEDT: completed with **0 tool calls**. The model wrote the `apply_patch` call as plain assistant text (a JSON code block) instead of a tool call, so nothing ran. `crew/src/nightshift.ts` was unchanged (same SHA-256 before and after). See `attemptA-stock-stderr.txt` and `attemptA-stock-result.json`.
- Attempt B: cancelled because the local provider settings were not applied. No change.
- Attempt C, with the adapter, session `sess_0fb46b716e995a90`: Tirion called `apply_patch`, but the edit failed because `~/.local` and `~/.config` were mode 775 (group-writable), which Tirion's file-mutation lease check rejected. Both directories were then set to 755. No change.
- Attempt D, with the adapter, session `sess_9b2b3831be39fd16`, 22:57:29 to 23:00:06 AEDT: Tirion made 4 tool calls and changed 1 file. The first `apply_patch` (22:58:06 AEDT) was rejected as stale; the retry applied the one-line change at 22:59:11 AEDT. See `attemptD-adapter-stderr.txt`.

The adapter is a small local proxy (`ollama_toolcall_adapter.py`) listening on `127.0.0.1:11436` and forwarding to Ollama on `127.0.0.1:11434`. When a request offered tools and the model's complete reply was a JSON tool call written as text, the adapter re-emitted that same call as `message.tool_calls`. It never edited repository files. Tirion was pointed at it by a temporary repo-local provider setting (`attemptD-local-settings.toml.used`), which was deleted after the run. The adapter was stopped after verification. See `adapter-log.txt`.

So the accurate statement is: Tirion's `apply_patch` produced the change, but only with the local adapter in front of Ollama. Stock headless Tirion made 0 tool calls.

## Overnight run

The overnight unattended run (6.51 hours, 33 cycles, 2026-12-21) opened **0 pull requests**. This later branch and its pull request were created by a person for review; they were not opened by the overnight crew.

## Verification of this branch (re-run 2026-12-22 23:32 AEDT)

- `npm run typecheck`: exit 0 (`rerun-typecheck.txt`)
- `npm test`: exit 0, target 5/5 passed, crew 6/6 passed (`rerun-test.txt`)

## Files

| File | Source |
| --- | --- |
| `tirion-change.diff` | `git diff` of the worktree after attempt D |
| `attemptA-stock-stderr.txt`, `attemptA-stock-stdout.json`, `attemptA-stock-result.json` | attempt A (stock) |
| `attemptA-stock-before-sha256.txt`, `attemptA-stock-after-sha256.txt` | attempt A file hashes |
| `attemptC-adapter-stderr.txt` | attempt C (adapter, lease failure) |
| `attemptD-adapter-stderr.txt`, `attemptD-adapter-result.json` | attempt D (adapter, success) |
| `attemptD-local-settings.toml.used` | temporary local provider setting pointing Tirion at the adapter |
| `prompt.txt` | task prompt given to Tirion (same for all attempts) |
| `adapter-log.txt` | adapter log showing text tool calls rewritten to `tool_calls` |
| `ollama_toolcall_adapter.py` (not on this branch) | adapter source. It was committed here as evidence in 969c8d9, then removed from this branch because it failed the SonarQube Cloud pull-request quality gate. It is still kept locally. |
| `rerun-typecheck.txt`, `rerun-test.txt` | verification re-run before committing |

Tirion session traces and config dumps were left out on purpose; they are kept locally.
