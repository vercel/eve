import { defineTool } from "eve/tools";
import { steered } from "eve/tools/approval";
import { editFile } from "eve/tools/edit_file";

export default defineTool({ ...editFile, approval: steered() });
