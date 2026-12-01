import { MODELS } from "../models.js";
import {
  ANALYST_OUTPUT_SCHEMA,
  CLASSIFIER_OUTPUT_SCHEMA,
  IMPLEMENTER_OUTPUT_SCHEMA,
  RESEARCHER_OUTPUT_SCHEMA,
  REVIEWER_OUTPUT_SCHEMA,
} from "./schemas.js";

/**
 * The five stations, each with the one description, model, and structured
 * output contract it shares between its subagent and its `run_<station>` tool.
 *
 * @remarks
 * A station's description is the routing hint the orchestrator reads, so the
 * subagent and the workflow tool must not drift apart. Keeping the pair in one
 * entry makes a description edit a single edit, and `defineStationAgent` /
 * `defineStationTool` read the same fields. Model ids stay centralized in
 * `agent/lib/models.ts`.
 */
export const STATIONS = {
  analyst: {
    description:
      "Analyze a classified work item against the real repository checkout and produce an " +
      "implementation plan: problem statement, approach, ordered steps, affected files, " +
      "risks, acceptance criteria, and test strategy. Planning only; writes no code. The " +
      "caller passes the work item, its classification, and any research findings in the " +
      "message, plus a research artifact id when the researcher saved a full memo. May " +
      "save its own deep supporting detail as an analysis artifact and return the id.",
    model: MODELS.analyst,
    outputSchema: ANALYST_OUTPUT_SCHEMA,
  },
  classifier: {
    description:
      "Write clarification questions for a work item that typed triage could not route, " +
      "or classify it when the decision model is unavailable: type (bug/feature/refactor/question/chore/security), " +
      "priority, complexity, affected area, and whether it is actionable or needs " +
      "clarification. Fast triage only; no analysis or implementation. The caller passes " +
      "the work item verbatim in the message.",
    model: MODELS.classifier,
    outputSchema: CLASSIFIER_OUTPUT_SCHEMA,
  },
  implementer: {
    description:
      "Execute an approved implementation plan in a checkout of the factory repository: " +
      "write the code on a feature branch, run the repository's own checks, commit, and " +
      "push the branch. Returns the branch name, per-file change summary, verification " +
      "results, and deviations. The caller passes the work item, classification, and full " +
      "analysis in the message, plus an artifact id when the analyst saved its full detail " +
      "as one; on a revision run it also passes the existing branch and the reviewer's " +
      "findings.",
    model: MODELS.implementer,
    outputSchema: IMPLEMENTER_OUTPUT_SCHEMA,
  },
  researcher: {
    description:
      "Research a topic on the open web for facts, statistics, primary sources, and links the " +
      "caller doesn't already have. Runs refined searches against reliable sources and returns " +
      "cited findings with confidence levels, plus the gaps it couldn't verify. May save a " +
      "long research memo as an artifact and return its id for later stations. The caller " +
      "passes the question and any known context in the message.",
    model: MODELS.researcher,
    outputSchema: RESEARCHER_OUTPUT_SCHEMA,
  },
  reviewer: {
    description:
      "Independently review a pushed factory branch against the original work item and its " +
      "acceptance criteria: fetch the branch, read the real diff, re-run cheap checks, and " +
      "return approve, request_changes, or reject with specific findings. Never modifies " +
      "code. The caller passes the work item, the analysis with acceptance criteria, the " +
      "branch name, and the implementer's report in the message, plus an artifact id when " +
      "the analyst saved its full detail as one.",
    model: MODELS.reviewer,
    outputSchema: REVIEWER_OUTPUT_SCHEMA,
  },
} as const;

export type StationId = keyof typeof STATIONS;
