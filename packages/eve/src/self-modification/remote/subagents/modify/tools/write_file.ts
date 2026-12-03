import { defineTool } from "eve/tools";
import { steered } from "eve/tools/approval";
import { writeFile } from "eve/tools/write_file";

export default defineTool({ ...writeFile, approval: steered() });
