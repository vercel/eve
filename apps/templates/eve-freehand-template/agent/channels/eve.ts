import { verifyHttpBasic, withAuthChallenges } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

const httpAuth = withAuthChallenges(
  (request: Request) => {
    const benchPassword = process.env.EVE_BENCH_AUTH_TOKEN;
    if (benchPassword) {
      const result = verifyHttpBasic(request.headers.get("authorization"), {
        username: "eve-bench",
        password: benchPassword,
      });
      return result.ok ? result.sessionAuth : null;
    }
    const apiKey = process.env.EVE_API_KEY;
    if (!apiKey) return null;
    const result = verifyHttpBasic(request.headers.get("authorization"), {
      username: "eve",
      password: apiKey,
    });
    return result.ok ? result.sessionAuth : null;
  },
  [{ scheme: "Basic", parameters: { realm: "eve-freehand", charset: "UTF-8" } }],
);

export default eveChannel({ auth: [httpAuth] });
