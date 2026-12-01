import { askQuestion } from "eve/tools/ask_question";
import readFile from "eve/tools/read_file";
import webFetch from "eve/tools/web_fetch";
import { webSearch } from "eve/tools/web_search";

/**
 * The opt-in built-in tools every specialist adds back.
 *
 * @remarks
 * Every agent sets `defaultTools: false`, so a built-in it needs is enabled by a file under its own
 * `tools/`. Subagents inherit nothing, which leaves five identical copies of each of these files.
 * The reasons they are on at all live here once, and each specialist's file is a factory call, so a
 * change to that reasoning has one home instead of five that can drift.
 *
 * `read_file` opens the `references/` files of a loaded skill. `web_fetch` and `web_search` are how
 * a specialist reads the web: with no shell there is no `curl`, so every source arrives as one
 * converted document. `ask_question` is the only way a specialist reaches the person mid-task,
 * because its reply goes to the lead rather than to them.
 *
 * @see {@link https://eve.dev/docs/concepts/built-in-tools | Built-in tools}
 *
 * @packageDocumentation
 */

/**
 * Tool that asks the person one question and waits for the answer.
 *
 * @returns The `ask_question` tool definition.
 */
export const askQuestionTool = () => askQuestion;

/**
 * Tool that reads a text file from the agent's sandbox.
 *
 * @returns The `read_file` tool definition.
 */
export const readFileTool = () => readFile;

/**
 * Tool that fetches a URL from the app runtime and returns converted markdown.
 *
 * @returns The `web_fetch` tool definition.
 */
export const webFetchTool = () => webFetch;

/**
 * Tool that searches the web and returns ranked results.
 *
 * @remarks
 * Exa is the provider eve uses for Gateway models when none is named; it is named here so a change
 * of provider is one deliberate edit rather than five.
 *
 * @returns The configured `web_search` tool definition.
 */
export const webSearchTool = () => webSearch({ provider: "exa" });
