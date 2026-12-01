import { stationSandbox } from "../../lib/github/repo-sandbox.js";

/**
 * Analyst sandbox: a ready-to-read checkout of the factory repository.
 *
 * @remarks
 * The clone and setup run once per session. The analyst only reads; its
 * instructions forbid modification.
 */
const { environment, sandbox } = stationSandbox();

export { environment };
export default sandbox;
