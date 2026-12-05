"""Calls one tool on a streamable-HTTP MCP server: mcp_call.py URL TOOL JSON_ARGUMENTS."""

import json
import sys
import urllib.request

url, tool, arguments = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
request = urllib.request.Request(
    url,
    data=json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool, "arguments": arguments},
        }
    ).encode(),
    headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
)
with urllib.request.urlopen(request, timeout=60) as response:
    result = json.load(response)["result"]
print(result["content"][0]["text"])
if result.get("isError"):
    sys.exit(1)
