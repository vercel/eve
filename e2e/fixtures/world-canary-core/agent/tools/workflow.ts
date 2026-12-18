import { workflow } from "eve/tools/workflow";

export default workflow({ mode: "execute", tools: true, exclude: ["worker"] });
