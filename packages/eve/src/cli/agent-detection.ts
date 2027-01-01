import { determineAgent } from "@vercel/detect-agent";

export async function isCodingAgentLaunch(): Promise<boolean> {
  return (await determineAgent()).isAgent;
}
