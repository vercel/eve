import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "Dist-only gadget extension, consumer toolkit_ping override, and local_ping coexist and run.",
  async test(t) {
    await t.send("GADGET-OVERRIDE-PING");

    t.succeeded();
    t.calledTool("gadget__gadget_echo", {
      output: { message: "eve", reply: "gadget-reply:eve" },
    });
    t.calledTool("toolkit__toolkit_ping", {
      output: { reply: "consumer-override-ping" },
    });
    t.calledTool("local_ping", {
      output: { reply: "local-ping" },
    });
    t.messageIncludes("GADGET-OVERRIDE-PING-COMPLETE");
  },
});
