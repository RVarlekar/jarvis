"""HTTP server + API. Standard library only.

    python agent/main.py [--open]

Binds to 127.0.0.1 only. The ElevenLabs and Anthropic keys never leave this process:
the browser posts text to /api/speak and audio to /api/listen and gets mp3 / a
transcript back.
"""
import json
import os
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from paths import APP_DIR as ROOT, BUNDLE_DIR, FROZEN  # noqa: E402

UI = BUNDLE_DIR / "ui"

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8")
    except Exception:
        pass


def load_env():
    env = ROOT / ".env"
    if not env.exists():
        return
    for line in env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            v = v.strip().strip('"').strip("'")
            if v:  # an empty `KEY=` means "not set", so defaults still apply
                os.environ.setdefault(k.strip(), v)


load_env()  # must run before `data` reads JARVIS_DEMO

import brain  # noqa: E402
import data  # noqa: E402
import memory  # noqa: E402
import tools  # noqa: E402
import vault as vaultmod  # noqa: E402
import voice  # noqa: E402

MAX_BODY = 25 * 1024 * 1024
PORT = int(os.environ.get("JARVIS_PORT", "8765"))


class Ctx:
    """Shared state: the index, the conversation, and a way to rebuild the index."""

    def __init__(self):
        self.lock = threading.RLock()
        self.history = []
        self.vault = None
        self.reload()

    def reload(self):
        roots = data.roots() + [("memory", data.memory_dir())]
        self.vault = vaultmod.Vault(roots)


ctx = Ctx()


def status():
    s = ctx.vault.stats()
    ib, cal = data.inbox(), data.calendar()
    return dict(
        demo=data.is_demo(), owner=data.owner(), notes=s["total"], edges=s["edges"], types=s["types"],
        flagged=s["flagged"],
        model=brain.brain_info(),
        voice=dict(tts=voice.available(), stt=voice.available()),
        inbox=ib["connected"], calendar=cal["connected"], finance=bool(data.finance()),
        web=bool(data.web_fixtures()) or data.web_allowed())


class Handler(BaseHTTPRequestHandler):
    server_version = "JARVIS"

    def log_message(self, fmt, *a):
        if os.environ.get("JARVIS_LOG"):
            super().log_message(fmt, *a)

    # -------------------------------------------------------------- plumbing
    def _host_ok(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        return host in ("localhost", "127.0.0.1", "[::1]")

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ValueError("request too large")
        return self.rfile.read(n)

    def _guard(self):
        if not self._host_ok():
            self._send(403, {"error": "bad host"})
            return False
        return True

    # -------------------------------------------------------------- GET
    def do_GET(self):
        if not self._guard():
            return
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            with ctx.lock:
                v = ctx.vault
                if u.path == "/api/status":
                    return self._send(200, status())
                if u.path == "/api/graph":
                    g = v.graph()
                    g["stats"] = v.stats()
                    return self._send(200, g)
                if u.path == "/api/note":
                    n = v.get(q.get("id", ""))
                    return self._send(200 if n else 404, n or {"error": "no such note"})
                if u.path == "/api/path":
                    return self._send(200, {"path": [v._brief(i) for i in v.path(q.get("a", ""), q.get("b", ""))]})
                if u.path == "/api/memory":
                    return self._send(200, {"files": memory.list_files(), "dir": "memory/" + ("_demo/" if data.is_demo() else "")})
        except Exception as e:  # noqa: BLE001
            return self._send(500, {"error": str(e)})
        return self._static(u.path)

    def _static(self, path):
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        f = (UI / rel).resolve()
        if UI.resolve() not in f.parents or not f.is_file():
            return self._send(404, {"error": "not found"})
        ctype = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}.get(f.suffix, "application/octet-stream")
        self._send(200, f.read_bytes(), ctype)

    # -------------------------------------------------------------- POST
    def do_POST(self):
        if not self._guard():
            return
        if self.headers.get("X-Jarvis") != "1":  # blocks cross-site form posts
            return self._send(403, {"error": "missing X-Jarvis header"})
        u = urlparse(self.path)
        try:
            raw = self._body()
            if u.path == "/api/listen":
                text = voice.transcribe(raw, self.headers.get("Content-Type", "audio/webm"))
                return self._send(200, {"text": text})
            body = json.loads(raw or b"{}")
            if u.path == "/api/speak":
                return self._send(200, voice.speak(body.get("text", "")), "audio/mpeg")
            with ctx.lock:
                if u.path == "/api/ask":
                    return self._send(200, brain.respond(ctx, body.get("text", "")))
                if u.path == "/api/tool":
                    name = body.get("name")
                    if name not in tools.TOOLS:
                        return self._send(400, {"error": "unknown tool"})
                    r = tools.TOOLS[name][0](ctx, **body.get("args", {}))
                    res = dict(say=r["say"], cards=[r["card"]] if r.get("card") else [], tool=name,
                               sources=r["sources"], route="direct", note=None)
                    ctx.history.append({"role": "user", "content": f"[{name}]"})
                    ctx.history.append({"role": "assistant", "content": r["say"], "tool": name, "sources": r["sources"],
                                        "rows": (r["card"] or {}).get("rows", []), "query": None})
                    return self._send(200, res)
                if u.path == "/api/reset":
                    ctx.history.clear()
                    return self._send(200, {"ok": True})
            return self._send(404, {"error": "not found"})
        except voice.VoiceError as e:
            return self._send(502, {"error": str(e)})
        except (ValueError, KeyError, TypeError) as e:
            return self._send(400, {"error": str(e)})
        except Exception as e:  # noqa: BLE001
            return self._send(500, {"error": f"{type(e).__name__}: {e}"})


def main():
    url = f"http://localhost:{PORT}/"
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        print(f"Port {PORT} is already in use, so JARVIS is probably running. Opening it: {url}")
        webbrowser.open(url)
        return
    s = ctx.vault.stats()
    print(f"JARVIS  {'DEMO (invented data)' if data.is_demo() else 'REAL DATA'}   {s['total']} notes, {s['edges']} links")
    bi = brain.brain_info()
    print(f"  brain  : {bi['name'] if bi['available'] else 'keyword routing'}" + (f"  ({bi['reason']})" if bi["reason"] else ""))
    print(f"  voice  : {'ElevenLabs' if voice.available() else 'off (set ELEVENLABS_API_KEY)'}")
    print(f"  open   : {url}")
    if ("--open" in sys.argv or FROZEN) and not os.environ.get("JARVIS_NO_OPEN"):
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
