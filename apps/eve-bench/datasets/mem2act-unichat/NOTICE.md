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

- Five QA items (`qa_296`, `qa_155`, `qa_089`, `qa_014`, `qa_313`) were picked from the small split. Each has all of its evidence in a single session.
- The conversations are reformatted. Each original user turn becomes one replayed message in `instruction.md` or `turns.json`. Assistant replies, tool calls and tool results between user turns are quoted as plain text. The "Role definition ... Please continue your answer" wrapper around the first user turn of some source conversations is removed. The full history is kept otherwise.
- The target tool schema and the expected tool call come from the QA item unchanged.
- The verifier (`tests/check.mjs`) is new. It accepts one tool call in `/app/answer.json` and scores it 1 or 0 by exact tool name and argument match. The paper's F1, BLEU-1 and slot accuracy are not computed.
- `_shared/generate.py` regenerates every task directory from a clone of the repository.
