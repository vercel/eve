import { defineTool } from "eve/tools";
import { steered } from "eve/tools/approval";
import { readFile } from "eve/tools/read_file";

export default defineTool({ ...readFile, approval: steered() });
