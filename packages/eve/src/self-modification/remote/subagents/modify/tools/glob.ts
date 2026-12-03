import { defineTool } from "eve/tools";
import { steered } from "eve/tools/approval";
import { glob } from "eve/tools/glob";

export default defineTool({ ...glob, approval: steered() });
