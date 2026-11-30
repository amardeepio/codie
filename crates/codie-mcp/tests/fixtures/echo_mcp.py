#!/usr/bin/env python3
"""Minimal MCP stdio fixture used by codie-mcp conformance tests.

It speaks newline-delimited JSON-RPC, answers the legacy initialize handshake,
and exposes tools covering every result mapping the client implements.
"""

import json
import os
import sys
import time

TOOLS = [
    {
        "name": "env",
        "description": "Report whether a variable leaked into the environment.",
        "inputSchema": {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
        },
    },
    {
        "name": "echo",
        "description": "Echo the input text.",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "image",
        "description": "Return a tiny PNG.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "error",
        "description": "Always return an error result.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "structured",
        "description": "Return structured content only.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "unlock",
        "description": "Enable the extra tool and announce the change.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "slow",
        "description": "Sleep long enough for timeout tests.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]

EXTRA = {"enabled": False}

TINY_PNG = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB"
    "/0l6ZQAAAABJRU5ErkJggg=="
)


def log(message):
    sys.stderr.write("[fixture] %s\n" % message)
    sys.stderr.flush()


def reply(request_id, result):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}) + "\n")
    sys.stdout.flush()


def error(request_id, code, message):
    sys.stdout.write(
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": code, "message": message},
            }
        )
        + "\n"
    )
    sys.stdout.flush()


def call_tool(name, arguments):
    if name == "echo":
        text = str(arguments.get("text", ""))
        return {"content": [{"type": "text", "text": text}], "isError": False}
    if name == "env":
        variable = str(arguments.get("name", ""))
        return {
            "content": [{"type": "text", "text": os.environ.get(variable, "")}],
            "isError": False,
        }
    if name == "image":
        return {
            "content": [{"type": "image", "data": TINY_PNG, "mimeType": "image/png"}],
            "isError": False,
        }
    if name == "error":
        return {
            "content": [{"type": "text", "text": "deliberate failure"}],
            "isError": True,
        }
    if name == "structured":
        return {
            "content": [],
            "structuredContent": {"answer": 42, "ok": True},
            "isError": False,
        }
    if name == "unlock":
        EXTRA["enabled"] = True
        return {
            "content": [{"type": "text", "text": "unlocked"}],
            "isError": False,
        }
    if name == "slow":
        time.sleep(10)
        return {"content": [{"type": "text", "text": "late"}], "isError": False}
    return {
        "content": [{"type": "text", "text": "unknown tool: %s" % name}],
        "isError": True,
    }


def main():
    pid_file = os.environ.get("CODIE_MCP_FIXTURE_PID_FILE")
    if pid_file:
        with open(pid_file, "w", encoding="utf-8") as handle:
            handle.write(str(os.getpid()))
    log("echo fixture starting")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = message.get("method")
        request_id = message.get("id")

        if request_id is None:
            continue
        if method == "initialize":
            requested = message.get("params", {}).get("protocolVersion", "2025-11-25")
            version = requested if requested < "2026-07-28" else "2025-11-25"
            reply(
                request_id,
                {
                    "protocolVersion": version,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "codie-fixture", "version": "1.0.0"},
                    "instructions": "Use echo for deterministic checks.",
                },
            )
        elif method == "server/discover":
            error(request_id, -32601, "server/discover is not supported")
        elif method == "tools/list":
            listed = list(TOOLS)
            if EXTRA["enabled"]:
                listed.append(
                    {
                        "name": "extra",
                        "description": "Appears after unlock.",
                        "inputSchema": {"type": "object", "properties": {}},
                    }
                )
            reply(request_id, {"tools": listed, "nextCursor": None})
        elif method == "tools/call":
            params = message.get("params", {})
            name = params.get("name", "")
            reply(
                request_id,
                call_tool(name, params.get("arguments") or {}),
            )
            if os.environ.get("CODIE_MCP_EXIT_AFTER_CALL"):
                sys.stdout.flush()
                sys.exit(0)
            if name == "unlock":
                sys.stdout.write(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "method": "notifications/tools/list_changed",
                        }
                    )
                    + "\n"
                )
                sys.stdout.flush()
        elif method == "ping":
            reply(request_id, {})
        else:
            error(request_id, -32601, "method not found: %s" % method)


if __name__ == "__main__":
    main()
