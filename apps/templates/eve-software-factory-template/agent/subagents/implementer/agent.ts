import { defineStationAgent } from "../../lib/stations/agent.js";

/**
 * Station 3: implementation.
 *
 * @remarks
 * Executes the analyst's plan in its own checkout of the factory repository,
 * verifies the work with the repository's own checks, commits on a feature
 * branch, and pushes it with the `push_branch` tool. The push is the
 * station's only side effect. Its push tool accepts feature branches only
 * and transfers only Git objects into a fresh bare repository in a disposable
 * sandbox. Repository code never shares a brokered credential window.
 * The orchestrator opens the pull request after review.
 */
export default defineStationAgent("implementer");
