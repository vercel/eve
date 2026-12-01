import { stationSandbox } from "../../lib/github/repo-sandbox.js";

/**
 * Reviewer sandbox: an independent checkout of the factory repository.
 *
 * @remarks
 * Reviewing in a separate sandbox from the implementer is deliberate: the
 * reviewer fetches the pushed branch itself with `checkout_branch` and sees
 * that branch, not the implementer's working state.
 */
const { environment, sandbox } = stationSandbox();

export { environment };
export default sandbox;
