"""Serves one LOCA-bench stdio MCP server over streamable HTTP and exposes its evaluator.

POST /mcp        streamable-HTTP MCP endpoint (stateless) for the wrapped LOCA server.
POST /evaluate   (only with --eval-cmd) runs LOCA's evaluator against this container's database and answers
                 {"passed": true|false}. The request body, when --eval-file is set, is
                 written to <workspace>/<eval-file> first. Requires the X-Eval-Token header.
GET  /healthz    readiness probe.
"""

import argparse
import contextlib
import importlib.util
import json
import os
import subprocess
import sys

import uvicorn
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

EVAL_TIMEOUT_SEC = 120


def load_server(spec: str, kwargs: dict):
    path, _, cls_name = spec.partition(":")
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(path))))
    module_spec = importlib.util.spec_from_file_location("loca_server", path)
    module = importlib.util.module_from_spec(module_spec)
    module_spec.loader.exec_module(module)
    return getattr(module, cls_name)(**kwargs)


def create_app(args) -> Starlette:
    server = load_server(args.server, json.loads(args.server_kwargs))
    manager = StreamableHTTPSessionManager(app=server.server, json_response=True, stateless=True)

    class McpEndpoint:
        async def __call__(self, scope, receive, send):
            await manager.handle_request(scope, receive, send)

    async def evaluate(request: Request) -> JSONResponse:
        if request.headers.get("x-eval-token") != args.eval_token:
            return JSONResponse({"error": "forbidden"}, status_code=403)
        if args.eval_file:
            with open(os.path.join(args.workspace, args.eval_file), "wb") as handle:
                handle.write(await request.body())
        result = subprocess.run(
            args.eval_cmd,
            shell=True,
            capture_output=True,
            text=True,
            timeout=EVAL_TIMEOUT_SEC,
            cwd=args.task_root,
        )
        print(result.stdout, file=sys.stderr)
        print(result.stderr, file=sys.stderr)
        return JSONResponse({"passed": result.returncode == 0})

    async def healthz(_: Request) -> JSONResponse:
        return JSONResponse({"ok": True})

    @contextlib.asynccontextmanager
    async def lifespan(_: Starlette):
        async with manager.run():
            yield

    routes = [Route("/mcp", McpEndpoint()), Route("/healthz", healthz, methods=["GET"])]
    if args.eval_cmd:
        routes.append(Route("/evaluate", evaluate, methods=["POST"]))
    return Starlette(
        routes=routes,
        lifespan=lifespan,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True, help="path/to/server.py:ClassName")
    parser.add_argument("--server-kwargs", default="{}", help="JSON constructor arguments")
    parser.add_argument("--task-root", required=True)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--eval-cmd", help="evaluator command; without it /evaluate is not served")
    parser.add_argument("--eval-file")
    parser.add_argument("--eval-token")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    if args.eval_cmd and not args.eval_token:
        parser.error("--eval-cmd requires --eval-token")
    uvicorn.run(create_app(args), host="0.0.0.0", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
