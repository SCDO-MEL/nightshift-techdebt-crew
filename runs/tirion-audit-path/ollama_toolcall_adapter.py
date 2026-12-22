
#!/usr/bin/env python3
"""Local protocol adapter: Ollama 0.32+ runs qwen2.5-coder with --no-jinja/chatml, so the model's
bare-JSON tool calls ({"name":..., "arguments":...}) are returned as plain assistant text instead of
message.tool_calls. This proxy forwards everything to Ollama on 127.0.0.1:11434 unchanged, and only
when the request carried tools AND the complete assistant text is exactly a JSON tool call (optionally
in a json fence, optionally preceded by short prose) for a tool that was offered, it re-emits that same
call as message.tool_calls. It never touches repository files."""
import json, re, sys, datetime
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import http.client

UP_HOST, UP_PORT = "127.0.0.1", 11434
LOG = "/home/nightshift/nightshift/bns4-evidence/adapter/adapter.log"

def log(msg):
    with open(LOG, "a") as f:
        f.write(datetime.datetime.now().astimezone().isoformat(timespec="seconds") + " " + msg + "\n")

def extract_calls(text, offered):
    t = text.strip()
    # strip prose before a fenced block
    m = re.search(r"```(?:json)?\s*(.*?)\s*```", t, re.S)
    if m:
        t = m.group(1).strip()
    calls = []
    dec = json.JSONDecoder()
    idx = 0
    # allow leading prose before first '{'
    b = t.find("{")
    if b < 0:
        return None
    if t[:b].strip() and not m:
        # prose + bare json: accept only if prose is short
        if len(t[:b]) > 400:
            return None
    t = t[b:]
    while idx < len(t):
        while idx < len(t) and t[idx] in " \n\r\t,":
            idx += 1
        if idx >= len(t):
            break
        try:
            obj, end = dec.raw_decode(t, idx)
        except Exception:
            return None
        if not (isinstance(obj, dict) and isinstance(obj.get("name"), str) and isinstance(obj.get("arguments"), dict)):
            return None
        if offered and obj["name"] not in offered:
            return None
        calls.append(obj)
        idx = end
    return calls or None

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def _forward(self, method):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        req = None
        try:
            req = json.loads(body) if body else None
        except Exception:
            req = None
        adapt = (method == "POST" and self.path.startswith("/api/chat") and isinstance(req, dict) and req.get("tools"))
        conn = http.client.HTTPConnection(UP_HOST, UP_PORT, timeout=3600)
        hdrs = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length", "connection")}
        conn.request(method, self.path, body=body if body else None, headers=hdrs)
        resp = conn.getresponse()
        if not adapt:
            data = resp.read()
            self.send_response(resp.status)
            for k, v in resp.getheaders():
                if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        offered = set()
        for t in req.get("tools") or []:
            nm = (t.get("function") or {}).get("name")
            if nm: offered.add(nm)
        streaming = req.get("stream", True)
        raw = resp.read()
        lines = [l for l in raw.decode("utf-8", "replace").split("\n") if l.strip()]
        objs = [json.loads(l) for l in lines] if streaming else [json.loads(raw)]
        text = "".join((o.get("message") or {}).get("content") or "" for o in objs)
        native = any((o.get("message") or {}).get("tool_calls") for o in objs)
        calls = None if native else extract_calls(text, offered | {"invoke_deferred_tool"})
        log("chat model=%s stream=%s offered_tools=%d native_tool_calls=%s text_len=%d adapted=%s" % (
            req.get("model"), streaming, len(offered), native, len(text), [c["name"] for c in calls] if calls else None))
        if calls:
            log("  original assistant text: " + json.dumps(text)[:3000])
            tc = [{"function": {"name": c["name"], "arguments": c["arguments"]}} for c in calls]
            last = objs[-1]
            out = dict(last)
            out["message"] = {"role": "assistant", "content": "", "tool_calls": tc}
            out["done"] = True
            payload_objs = [out]
            log("  emitted tool_calls: " + json.dumps(tc)[:3000])
        else:
            payload_objs = objs
        if streaming:
            data = "".join(json.dumps(o) + "\n" for o in payload_objs).encode()
        else:
            data = json.dumps(payload_objs[0]).encode()
        self.send_response(resp.status)
        self.send_header("Content-Type", "application/x-ndjson" if streaming else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self): self._forward("POST")
    def do_GET(self): self._forward("GET")
    def do_HEAD(self): self._forward("HEAD")
    def do_DELETE(self): self._forward("DELETE")

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 11436
    log("adapter starting on 127.0.0.1:%d -> %s:%d" % (port, UP_HOST, UP_PORT))
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
