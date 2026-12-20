"""Exercise the packaged CLI in a real PTY with a local streaming tool-call fixture."""

import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        message = body["messages"][-1]
        task = message["role"] == "user" and "do-worker" in str(message["content"])
        write = task and any(tool["function"]["name"] == "write" for tool in body.get("tools", []))
        delta = {"role": "assistant", "content": "fixture-reply"}
        if write:
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "call_write", "type": "function",
                "function": {"name": "write", "arguments": json.dumps({
                    "filePath": "result.txt", "content": "worker-changed",
                })},
            }]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunk = {
            "id": "chatcmpl_demo", "model": "demo", "object": "chat.completion.chunk", "created": 1234,
            "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
        }
        self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        chunk["choices"][0].update(delta={}, finish_reason="tool_calls" if write else "stop")
        chunk["usage"] = {"completion_tokens": 5, "prompt_tokens": 8, "total_tokens": 13}
        self.wfile.write(("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode())


def launch(args, env, directory):
    if os.name == "nt":
        from winpty import PtyProcess
        # PyWinPTY quotes argv itself. Passing a pre-quoted string doubles
        # the quotes around paths with spaces on Windows.
        return PtyProcess.spawn(args, env=env, cwd=str(directory), dimensions=(40, 140))
    import pexpect
    return pexpect.spawn(args[0], args[1:], env=env, cwd=str(directory), encoding="utf-8", dimensions=(40, 140))


def test(root, server):
    project = root / "demo project"
    subprocess.run(["git", "init", "-q", str(project)], check=True)
    target = project / "result.txt"
    target.write_text("original")
    config = {
        "model": "fixture/demo", "small_model": "fixture/demo", "enabled_providers": ["fixture"],
        "provider": {"fixture": {
            "npm": "@ai-sdk/openai-compatible", "name": "Fixture",
            "options": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "fake"},
            "models": {"demo": {"name": "demo"}},
        }},
    }
    env = dict(os.environ, HOME=str(root), USERPROFILE=str(root), PWD=str(project),
               XDG_CONFIG_HOME=str(root/"conf"), XDG_CACHE_HOME=str(root/"cache"),
               XDG_STATE_HOME=str(root/"state"), XDG_DATA_HOME=str(root/"data"),
               LINGCODE_SKIP_LOGIN_CHECK="1", OPENCODE_DISABLE_MODELS_FETCH="1",
               OPENCODE_DISABLE_DEFAULT_PLUGINS="1", OPENCODE_DISABLE_AUTOUPDATE="1",
               OPENCODE_DISABLE_LSP_DOWNLOAD="1", OPENCODE_DISABLE_EXTERNAL_FEATURES="1",
               OPENCODE_CONFIG_CONTENT=json.dumps(config), TERM="xterm-256color")
    args = [*sys.argv[1:], "tui", "--provider", "fixture", "--model", "demo", "--pure", "--project", str(project)]
    child = launch(args, env, project)
    output = queue.Queue()

    def read():
        try:
            while True:
                block = child.read() if os.name == "nt" else child.read_nonblocking(4096, timeout=90)
                if not block:
                    break
                output.put(block)
        except (EOFError, ConnectionAbortedError):
            pass
        except Exception as error:
            if error.__class__.__name__ != "EOF":
                raise
        finally:
            output.put(None)

    threading.Thread(target=read, daemon=True).start()
    ansi = re.compile(r"\033\[[0-?]*[ -/]*[@-~]")
    buffer = ""

    def expect(needle):
        nonlocal buffer
        deadline = time.monotonic() + 60
        while True:
            buffer = ansi.sub("", buffer)
            if needle in buffer:
                buffer = buffer.split(needle, 1)[1]
                return
            if "Command failed:" in buffer or "fatal:" in buffer:
                raise AssertionError((needle, buffer[-2000:]))
            left = deadline - time.monotonic()
            if left <= 0 or output.empty() and not child.isalive():
                raise AssertionError((needle, buffer[-2000:]))
            try:
                block = output.get(timeout=left)
            except queue.Empty:
                raise AssertionError((needle, buffer[-2000:])) from None
            if block is None:
                raise AssertionError((needle, buffer[-2000:]))
            buffer += block

    def command(line, reply):
        child.write(line + "\r")
        expect(reply)
        print(line, "=>", reply, flush=True)

    try:
        expect("/sessions")
        command("/bg do-worker", "Background #2")
        command("/switch 2", "Background")
        expect("Ready · #2")
        assert target.read_text() == "original"
        command("/diff", "+worker-changed")
        command("/quit", "/quit !")
        command("/switch 1", "Project")
        target.write_text("local")
        command("/apply 2", "Conflict or unsafe path: result.txt")
        assert target.read_text() == "local"
        target.write_text("original")
        command("/apply 2", "Applied #2")
        assert target.read_text() == "worker-changed"
        command("/apply 2", "No supported file changes")
        command("/undo", "undo complete")
        assert target.read_text() == "original"
        command("/redo", "redo complete")
        assert target.read_text() == "worker-changed"
        command("/switch 2", "Background")
        command("/undo", "undo complete")
        command("/redo", "redo complete")
        command("/switch 1", "Project")
        command("/apply 2", "No supported file changes")
        child.write("/quit\r")
        deadline = time.monotonic() + 25
        while child.isalive() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not child.isalive(), "Terminal did not close"
    finally:
        child.close(force=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test(Path(directory), server)
        finally:
            server.shutdown()
