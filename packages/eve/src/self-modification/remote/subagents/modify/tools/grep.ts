import { defineTool } from "eve/tools";
import { steered } from "eve/tools/approval";
import { grep } from "eve/tools/grep";

export default defineTool({ ...grep, approval: steered() });
