import { disableRoute } from "eve/channels";

// Factory wakes stay on app/api/board/[[...path]]/factory.ts until @eve/board coexists with sync.
export default disableRoute();
