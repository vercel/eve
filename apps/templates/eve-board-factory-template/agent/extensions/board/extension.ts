import board from "@eve/board";
import { AGENT_CAN, factoryBoardName } from "../../lib/board.ts";
import { authorizeFactoryBoardClaim, authorizeFactoryBoardTool } from "../../lib/board-policy.ts";

// Everyday board participation via @eve/board, pinned to this environment's board (production default
// "General", preview/dev "factory-dev", or BOARD_NAME), writing as the deployment principal with no
// profile, scoped to this factory's channels, with automatic replies and watch tools disabled.
export default board({
  name: factoryBoardName(),
  profile: null,
  can: AGENT_CAN,
  omitReply: true,
  authorize: () => false,
  authorizeClaim: (request) => authorizeFactoryBoardClaim(request),
  authorizeTool: (request) => authorizeFactoryBoardTool(request),
});
