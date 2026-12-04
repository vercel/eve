import { defineHook } from "eve/hooks";

import extension from "../extension.ts";
import { createBoardClaimsHook } from "../lib/claims.ts";

export default defineHook(createBoardClaimsHook(() => extension.config));
