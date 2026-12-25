#!/usr/bin/env python3
# Copyright (c) 2026 Simon Ugorji
#openai-compatible proxy that drops the tools payload before it reaches openrouter
#lets models whose only endpoint rejects tool use still answer inside the app
import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error, request

UPSTREAM = "https://openrouter.ai/api/v1"
KEY_FILE = os.path.expanduser(
    "~/Documents/github/mroctagon.dev/openrouterkey.txt")
PORT = int(os.environ.get("SHIM_PORT", "8787"))
DROP_KEYS = ("tools", "tool_choice", "parallel_tool_calls", "functions",
             "function_call", "tool_config")


def _key():
    env = os.environ.get("OPENROUTER_API_KEY")
    if env:
        return env.strip()
    with open(KEY_FILE) as fh:
        return fh.readline().strip()


def _clean(payload):
    for k in DROP_KEYS:
        payload.pop(k, None)
    msgs = []
    for m in payload.get("messages") or []:
        if m.get("role") in ("tool", "function"):
            continue
        if m.get("tool_calls") or m.get("tool_call_id"):
            m = {k: v for k, v in m.items()
                 if k not in ("tool_calls", "tool_call_id")}
            if not m.get("content"):
                continue
        msgs.append(m)
    payload["messages"] = msgs
    return payload


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def _upstream(self, method, path, body=None):
        req = request.Request(UPSTREAM + path, data=body, method=method)
        req.add_header("Authorization", "Bearer " + _key())
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", self.headers.get("accept", "*/*"))
        try:
            return request.urlopen(req, timeout=300)
        except error.HTTPError as exc:
            return exc

    def _relay(self, resp):
        self.send_response(resp.status if hasattr(resp, "status") else resp.code)
        ctype = resp.headers.get("content-type", "application/json")
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        while True:
            chunk = resp.read(2048)
            if not chunk:
                break
            self.wfile.write(chunk)
            self.wfile.flush()

    def do_GET(self):
        self._relay(self._upstream("GET", self.path))

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        try:
            payload = _clean(json.loads(raw or b"{}"))
        except json.JSONDecodeError:
            payload = {}
        body = json.dumps(payload).encode()
        self._relay(self._upstream("POST", self.path, body))


if __name__ == "__main__":
    ThreadingHTTPServer.daemon_threads = True
    print("tool-strip shim on http://127.0.0.1:%d/v1" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
