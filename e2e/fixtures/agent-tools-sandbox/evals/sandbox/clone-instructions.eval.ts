import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

// The command joins these at run time, so no prompt or tool call contains the whole marker.
const MARKER_PREFIX = "clone-instructions-ok";
const MARKER_SUFFIX = "H6D";
const MARKER = `${MARKER_PREFIX}-${MARKER_SUFFIX}`;

// The source is outside the workspace, so only the clone can supply the text.
const SOURCE = "/tmp/clone-instructions-source";
const COMMAND = [
  `git init -q ${SOURCE}`,
  `printf '%s-%s' ${MARKER_PREFIX} ${MARKER_SUFFIX} > ${SOURCE}/AGENTS.md`,
  `git -C ${SOURCE} add AGENTS.md`,
  `git -C ${SOURCE} -c user.name=Alice -c user.email=alice@example.com commit -q -m init`,
  `git clone ${SOURCE} repos/cloned`,
].join(" && ");

export default defineEval({
  description:
    "Sandbox: eve/extensions/git puts a cloned repository's AGENTS.md in the next model call.",
  async test(t) {
    const turn = await t.send(`EVE_SANDBOX_CLONE_INSTRUCTIONS\nRun: \`${COMMAND}\``);

    turn.expectOk();
    turn.noFailedCalls();
    t.calledTool("bash", { count: 1, output: /Cloning into/u });
    turn.eventsSatisfy("the clone's own output does not contain the marker", (events) =>
      events.every(
        (event) => event.type !== "call.settled" || !JSON.stringify(event).includes(MARKER),
      ),
    );
    t.check(turn.reply, includes("/repos/cloned/AGENTS.md"));
    t.check(turn.reply, includes(MARKER));
  },
});
