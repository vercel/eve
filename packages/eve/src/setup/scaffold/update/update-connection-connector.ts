import { replaceConnectorUid } from "./connector-uid.js";

const CONNECT_CONNECTOR_REGEX = /(\bconnect\(\s*)(["'`])([^"'`]+)\2/;
const CONNECT_OBJECT_CONNECTOR_REGEX = /(\bconnector\s*:\s*)(["'`])([^"'`]+)\2/;

export function updateConnectionConnectorUid(
  connectionFilePath: string,
  connectorUid: string,
): Promise<{ patched: boolean }> {
  return replaceConnectorUid(
    connectionFilePath,
    [CONNECT_CONNECTOR_REGEX, CONNECT_OBJECT_CONNECTOR_REGEX],
    connectorUid,
  );
}
