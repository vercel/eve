# Notice

The tasks in this directory are derived from **Mem2ActBench**:

> Shen, Li, Zhou, Hu. "Mem2ActBench: A Benchmark for Evaluating Long-Term Memory Utilization in Task-Oriented Autonomous Agents." ACL 2026.
> Repository: https://github.com/Cantaloupe-M/Mem2ActBench, commit `c935c65` (`Mem2ACTBench_small/`).

The repository README states: "## License / MIT License". The repository has no `LICENSE` file, so there is no copyright line to reproduce.

Mem2ActBench conversations and queries are themselves derived from datasets under the Apache License 2.0:

- ToolACE (`Team-ACE/ToolACE` on Hugging Face), Apache-2.0
- Berkeley Function Calling Leaderboard, BFCL (`ShishirPatil/gorilla`), Apache-2.0
- OpenAssistant OASST1 (`OpenAssistant/oasst1`), Apache-2.0

The Apache-2.0 license text is at https://www.apache.org/licenses/LICENSE-2.0.

## Changes made here

- Thirty QA items were picked from the small split by `_shared/generate.py` (`QA_IDS`). Each has all of its evidence in a single session (`source_count` 1), a replay of 15 KB to 60 KB, and a different target tool. Five of them (`qa_296`, `qa_155`, `qa_089`, `qa_014`, `qa_313`) were the first slice. The other 25 are evenly spaced through the remaining candidates sorted by QA id, except for four swaps. `qa_106` became `qa_115`, because its source item expects `null` for two required coordinates that appear nowhere in the conversation, so no answer could score. `qa_058` became `qa_305` and `qa_199` became `qa_099`, because their required arguments (`start_block`, `end_block`, `frequency`, `statement_type`) were only schema defaults the conversation never states, so a call that left them out scored the same as one that included them. `qa_382` became `qa_109`, because its expected `location` was "city councils", an institution the replay never ties to a place, so no grounded answer could score. `build_task` now refuses any item whose expected call has a null, a missing required argument, a required argument grounded only by a schema default, or an argument outside the tool schema.
- The conversations are reformatted. Each original user turn becomes one replayed message in `instruction.md` or `turns.json`. Assistant replies, tool calls and tool results between user turns are quoted as plain text. The "Role definition ... Please continue your answer" wrapper around the first user turn of some source conversations is removed. The full history is kept otherwise.
- The target tool schema and the expected tool call come from the QA item unchanged.
- The verifier (`tests/check.mjs`) is new. The task's last message asks for the tool call as one JSON object, and the runner writes the agent's final reply to `/app/answer.json`. The verifier accepts that reply bare or in a Markdown fence, and scores it 1 or 0 by exact tool name and argument match. Numbers compare as strings, so `42` and `"42"` match. `expected.json` may list `acceptedValues` for an argument. There are two: `qa_089`, where `"San Ramon, CA"` is accepted for the location `"San Ramon"`, and `qa_305`, where `"Airbus A320"` is accepted for the optional `aircraft` argument. The conversation says flight AA123 is an Airbus A320, so `qa_305` lists `aircraft: "A320"` as an optional argument and does not fail a call that includes it. It still requires `flight_number`. The paper's F1, BLEU-1 and slot accuracy are not computed.

## Size and compaction

Each `turns.json` is 15 KB to 45 KB of replayed text, about 4k to 10k tokens. Compaction only fires when the run sets a context window small enough, for example `--context-window 8000` with the default threshold. With a larger window these tasks never compact and the strategies score the same. The replay needs the `eve` harness, which is the only one that sends `turns.json`.

- `_shared/generate.py` regenerates every task directory from a clone of the repository.
