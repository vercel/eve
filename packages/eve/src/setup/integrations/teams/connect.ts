import {
  provisionChannelConnector,
  type ChannelConnectorInput,
  type ChannelConnectorSpec,
} from "../shared/connect.js";

export interface TeamsConnectorInput extends ChannelConnectorInput {
  name: string;
}

const TEAMS_CONNECTOR: ChannelConnectorSpec<TeamsConnectorInput> = {
  label: "Microsoft Teams",
  service: "microsoft-teams",
  name: (input) => input.name,
  triggerPath: "/eve/v1/teams",
  triggers: false,
  attachMode: "attach-only",
  createPhase: "Creating Microsoft Teams connector…",
  attachPhase: "Connecting Microsoft Teams activities…",
};

export async function provisionTeamsConnector(input: TeamsConnectorInput) {
  return await provisionChannelConnector(TEAMS_CONNECTOR, input);
}
