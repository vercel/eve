/**
 * Version of the turn-boundary and scoring rules in runner.mjs, recorded as the
 * `runnerProtocol` harness setting of every eve result. Baselines only
 * compare when their settings agree, so bump this whenever those rules change what
 * counts as an answered turn or how a trial is scored.
 *
 * 6: v27-only live streams, committed-line cursors, native model/usage/reply/turn evidence.
 * 7: stock HostSandbox, production HTTP Basic auth, session.end() teardown, and
 *    delegated-late usage accounting.
 */
export const RUNNER_PROTOCOL = 7;
