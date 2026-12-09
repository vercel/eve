import { writeFileSync } from "node:fs";

writeFileSync(".env.local", "CRM_API_KEY=local-crm-key\n");
