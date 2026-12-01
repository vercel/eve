import { stationSandbox } from "../../lib/github/repo-sandbox.js";

/**
 * Implementer sandbox: a ready-to-work checkout of the factory repository.
 *
 * @remarks
 * The clone and setup run once per session, then the implementer branches,
 * implements, verifies, and pushes from here.
 */
const { environment, sandbox } = stationSandbox();

export { environment };
export default sandbox;
