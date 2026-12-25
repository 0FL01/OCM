#!/usr/bin/env python3
"""Exercise OCM through native OpenCode 2 and a loopback Chat Completions server.

python3 tests/smoke.py --opencode /path/to/opencode
python3 tests/smoke.py --plugin github:0FL01/OCM#v0.2.2

The default loads the checkout directly. A GitHub spec requires network access;
only test trusted revisions, since plugins run with the user's privileges.
"""

import argparse
import base64
import json
import re
import secrets
import select
import shutil
import subprocess
import tempfile
import threading
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
ROOT = Path(__file__).resolve().parents[1]
MARKER = "OCM_READ_RESULT_87b13"
NOTE = "OCM_NOTE_8f790"
REJECT = "OCM_REJECT_DRAFT"
METER = "[OCM prev 2% 2000/100000 cache 25%]"
SUMMARY = "## Objective\n- OCM_CHECKPOINT\n\n## Next Move\n1. (none)"
REMOVED = {
    "write", "edit", "patch", "glob", "grep", "cd", "todowrite",
    "generate_image", "generate_video", "websearch",
}


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.send_error(404)
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        first = not self.server.requests
        self.server.requests.append(request)
        messages = json.dumps(request["messages"])
        if self.server.observe:
            self.server.observe()
        status = next(self.server.failures, None)
        if status:
            kind = {429: "rate_limit_error", 503: "server_error"}.get(status, "invalid_request_error")
            body = json.dumps({"error": {"message": f"Fixture HTTP {status}", "type": kind}}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if all(f"OCM_DONE_{i}" in messages for i in range(3)):
            self.server.delivered.set()
        last = request["messages"][-1]["content"]
        trigger = last == "Cross compaction threshold"
        if first or trigger or last == "Read again":
            # Only the actual native read result can introduce MARKER into history.
            delta = {"tool_calls": [{
                "index": 0, "id": f"call_fixture_{len(self.server.requests)}", "type": "function",
                "function": {"name": "read", "arguments": '{"path":"fixture.txt"}'},
            }]}
        elif request["messages"][-1]["content"] == "Run parallel shells":
            delta = {"tool_calls": [{
                "index": i, "id": f"call_parallel_{i}", "type": "function",
                "function": {"name": "shell", "arguments": json.dumps({
                    "command": f"printf 'OCM_DONE_%s' {i}", "background": i != 0,
                })},
            } for i in range(3)]}
        elif request["messages"][-1]["content"] == "Check restoration":
            # Split the output sentinel so the tool arguments cannot satisfy the assertion.
            cmd = "command -v ocm-recall && ocm-recall paths && printf 'RECALL_%s' READY"
            delta = {"tool_calls": [{
                "index": 0, "id": "call_recall", "type": "function",
                "function": {"name": "shell", "arguments": json.dumps({"command": cmd})},
            }]}
        else:
            compact = "<template>" in request["messages"][-1]["content"]
            delta = {"content": SUMMARY if compact else "Done."}

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(delta, finish=None, **extra):
            chunk = {
                "id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": 1,
                "model": "test", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                **extra,
            }
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())

        send({"role": "assistant", **delta})
        tokens = 85000 if trigger else 2000
        send({}, "tool_calls" if "tool_calls" in delta else "stop", usage={
            "prompt_tokens": tokens, "completion_tokens": 20, "total_tokens": tokens + 20,
            "prompt_tokens_details": {"cached_tokens": 500},
        })
        self.wfile.write(b"data: [DONE]\n\n")


def config(plugin, port):
    return {
        "shell": "bash", "update": "disable", "model": "mock/test",
        "compaction": {"auto": True, "background": False, "keep": {"tokens": 0}},
        "experimental": {"compaction_jobs": True, "todo": True},
        # Suppress local model discovery, not tools. OCM must filter the tools itself.
        "plugins": [
            plugin, "-opencode.provider.lmstudio", "-opencode.provider.ollama", "-opencode.provider.vllm",
        ],
        "permissions": [{"action": "shell", "resource": "*", "effect": "allow"}],
        "policies": [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            {"action": "provider.use", "resource": "mock", "effect": "allow"},
        ],
        "providers": {"mock": {
            "name": "Mock", "package": "@opencode/ai/providers/openai-compatible",
            "env": ["MOCK_KEY"],
            "settings": {"baseURL": f"http://{HOST}:{port}/v1", "encoding": "none"},
            "models": {"test": {"name": "Test", "capabilities": {"tools": True},
                                "limit": {"context": 100000, "output": 8192}}},
        }},
    }


@contextmanager
def opencode(binary, home, settings):
    work = home / "work"
    work.mkdir()
    (work / "fixture.txt").write_text(MARKER)
    conf = home / "config" / "opencode"
    conf.mkdir(parents=True)
    password = secrets.token_urlsafe(24)
    # Use an allowlist, never a copy of the calling agent's environment.
    env = {
        "PATH": "/usr/bin:/bin", "SHELL": "/bin/bash", "HOME": home, "TMPDIR": home,
        "XDG_CONFIG_HOME": conf.parent, "XDG_DATA_HOME": home / "data",
        "XDG_CACHE_HOME": home / "cache", "XDG_STATE_HOME": home / "state",
        "XDG_RUNTIME_DIR": home, "MOCK_KEY": "mock-only", "NO_COLOR": "1",
        "OPENCODE_SERVER_PASSWORD": password, "OPENCODE_DISABLE_MODELS_FETCH": "1",
        "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
        "OPENCODE_DISABLE_FREE_MODELS": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
    }
    plugin = settings["plugins"][0]
    if plugin.startswith("github:"):
        subprocess.run([binary, "plugin", "add", plugin], cwd=work, env=env, check=True, timeout=120)
        assert plugin in json.loads((conf / "opencode.json").read_text())["plugins"]
    (conf / "opencode.json").write_text(json.dumps(settings))
    args = [binary, "serve", "--hostname", HOST, "--port", "0"]
    with subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, text=True) as proc:
        try:
            if not select.select([proc.stdout], [], [], 30)[0]:
                raise TimeoutError("OpenCode did not start")
            line = proc.stdout.readline()
            match = re.search(r"http://127\.0\.0\.1:(\d+)", line)
            if not match:
                raise RuntimeError(f"Expected OpenCode 2 server address, got {line!r}")
            auth = base64.b64encode(f"opencode:{password}".encode()).decode()

            def post(path, **body):
                with closing(HTTPConnection(HOST, int(match[1]), timeout=60)) as conn:
                    conn.request("POST", f"/api/{path}", json.dumps(body), {
                        "Content-Type": "application/json", "Authorization": f"Basic {auth}",
                    })
                    resp = conn.getresponse()
                    data = resp.read()
                    if resp.status not in (200, 204):
                        raise RuntimeError(f"{path}: HTTP {resp.status}: {data[:500]!r}")
                    if data:
                        return json.loads(data)["data"]

            yield post
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def check_prefix(primary, summary):
    before, after = primary["messages"], summary["messages"]
    assert primary["tools"] == summary["tools"], "changed tool definitions or ordering"
    assert before[0]["role"] == "system" and "memory.json" in before[0]["content"]
    assert after[:len(before)] == before, "compaction rewrote the primary request prefix"
    assert METER in json.dumps(before) and "<template>" not in json.dumps(before)
    prompt = after[-1]["content"]
    assert "<template>" in prompt and "Do not continue the task or call tools" in prompt


def exercise(post, mock, home):
    requests = mock.requests
    sid = post("session", title="OCM smoke", model={"providerID": "mock", "id": "test"})["id"]
    context = home / "state" / "opencode" / "context" / sid
    memory = context / "memory.json"

    def turn(text=None, failures=(), observe=None, expected=None):
        start = len(requests)
        mock.failures = iter(failures)
        mock.observe = observe
        if text is None:
            post(f"session/{sid}/compact")
        else:
            post(f"session/{sid}/prompt", text=text)
        post(f"experimental/session/{sid}/wait")
        batch = requests[start:]
        if expected is None:
            expected = 2 if start == 0 or text == "Check restoration" else 1 + len(failures)
        assert len(batch) == expected, f"{text}: got {len(batch)} requests, expected {expected}"
        for request in batch:
            tools = {tool["function"]["name"] for tool in request["tools"]}
            assert {"shell", "read"} <= tools and not REMOVED & tools, sorted(tools)
        messages = json.dumps(batch[-1]["messages"])
        if text is not None and text != "Cross compaction threshold":
            assert text in messages, f"lost current user message: {text}"
        return messages

    initial = turn("Read fixture.txt")
    assert MARKER in initial and METER in initial, "missing read result or step meter"
    meter = json.loads((context / "meter.json").read_text())
    assert meter["lastInputTokens"] == 2000 and meter["lastCachedTokens"] == 500, meter
    assert meter["utilization"] == 0.02, meter
    assert meter["lastUncachedTokens"] == 1500 and meter["breakdown"]["removableMessageBytes"] > 0
    entries = (context / "index.jsonl").read_text().splitlines()
    (block,) = [e["id"] for e in map(json.loads, entries) if e["tools"] == ["read"]]

    def edit(exclude, notes=NOTE):
        draft = json.loads(memory.read_text())
        draft.update(exclude=exclude, notes=notes)
        tmp = memory.with_suffix(".tmp")
        tmp.write_text(json.dumps(draft))
        tmp.replace(memory)

    # Inspect the journal before each HTTP response, including the eventual success.
    archive = context / "archive" / "blocks"
    archived_read = archive / f"{block}.txt"
    journal = context / "last-good.json"
    previous = json.loads(journal.read_text())["good"]["revision"]
    attempts = []

    def observe():
        state = json.loads(journal.read_text())
        pending = state["pending"]
        attempts.append((pending and pending["value"], state["good"]["revision"], archived_read.exists()))

    edit([block])
    hidden = turn("Check exclusion", failures=(429, 503), observe=observe)
    original = requests[-3]["messages"]
    assert all(r["messages"] == original for r in requests[-2:]), "transient retry changed provider input"
    pending = attempts[0][0]
    assert pending and attempts == [(pending, previous, False)] * 3, "retry changed or published the pending edit"
    confirmed = json.loads(journal.read_text())
    assert confirmed["pending"] is None and confirmed["good"]["revision"] == pending["revision"]
    assert MARKER in archived_read.read_text()
    assert MARKER not in hidden and "call_fixture" not in hidden and NOTE in hidden
    assert METER not in hidden, "orphaned step meter"
    before = requests[-1]["messages"]
    extension = "\nOCM_APPEND_F3D1"
    edit([block], NOTE + extension)
    extended = turn("Check append")
    assert requests[-1]["messages"][:len(before)] == before, "appending a note rewrote earlier provider input"
    assert extended.count(NOTE) == 1 and "OCM_APPEND_F3D1" in extended and MARKER not in extended
    edit([], NOTE + extension)
    restored = turn("Check restoration")
    assert MARKER in restored and METER in restored and NOTE in restored
    assert "RECALL_READY" in restored, "ocm-recall is not available in the agent shell"

    for status in (400, 422):
        edit([block], REJECT)
        retried = turn(f"Check rollback {status}", failures=(status,))
        rejected = json.dumps(requests[-2]["messages"])
        assert REJECT in rejected and MARKER not in rejected
        assert REJECT not in retried and MARKER in retried and NOTE in retried and "OCM_APPEND_F3D1" in retried
        assert "[OCM: " not in retried, "ephemeral rollback diagnostic reached the provider"

    edit(["unknown-block"], REJECT)
    invalid = turn("Check invalid draft")
    assert REJECT not in invalid and MARKER in invalid and NOTE in invalid and "OCM_APPEND_F3D1" in invalid
    assert "[OCM: " not in invalid, "ephemeral draft diagnostic reached the provider"
    assert json.loads(memory.read_text())["exclude"] == []

    # The compaction hook must honor a fresh draft, not just the last accepted view.
    edit([block])
    summary_request = turn()
    assert MARKER not in summary_request and NOTE in summary_request and "OCM_APPEND_F3D1" not in summary_request
    resumed = turn("Resume after compaction")
    assert "OCM_CHECKPOINT" in resumed and NOTE in resumed and MARKER not in resumed
    assert json.loads(memory.read_text())["exclude"] == []
    assert MARKER in archived_read.read_text()
    # This user prompt was never excluded; only compaction can have archived it.
    assert any("Check restoration" in path.read_text() for path in archive.glob("*.txt"))

    # Synchronize on the actual native notices: their order and number of turns vary.
    post(f"session/{sid}/prompt", text="Run parallel shells")
    assert mock.delivered.wait(15), "missing background shell results"
    post(f"experimental/session/{sid}/wait")
    entries = (context / "index.jsonl").read_text().splitlines()
    (group,) = [e for e in map(json.loads, entries) if e["tools"] == ["shell"] * 3]
    assert group["noticeCount"] == 2 and group["prefixBytes"] > 0
    edit([group["id"]])
    hidden = turn("Hide parallel shells")
    assert "call_parallel_" not in hidden and "OCM_DONE_" not in hidden
    archived = (archive / f"{group['id']}.txt").read_text()
    assert all(f"OCM_DONE_{i}" in archived for i in range(3))
    edit([])
    restored = turn("Restore parallel shells")
    assert all(f"OCM_DONE_{i}" in restored for i in range(3))

    # Compare complete wire prefixes, not just the plugin's in-memory messages.
    edit([], "Second epoch")
    turn("Start new notes")
    turn("Read again", expected=2)
    edit([], "Second epoch" + extension)
    before = turn("Keep both fragments")
    assert "OCM working memory continuation" in before
    turn()
    check_prefix(*requests[-2:])
    resumed = turn("Read again", expected=2)
    assert "OCM_CHECKPOINT" in resumed and "OCM_APPEND_F3D1" in resumed
    turn("Read again", expected=2)
    resumed = turn("Cross compaction threshold", expected=3)
    primary, summary, _ = requests[-3:]
    check_prefix(primary, summary)
    assert json.dumps(primary["messages"]).count(METER) == 2
    assert json.dumps(summary["messages"]).count("[OCM prev ") == 3
    assert "OCM_CHECKPOINT" in resumed and "<template>" not in resumed and MARKER not in resumed


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    native = Path.home() / ".opencode" / "bin" / "opencode"
    parser.add_argument("--opencode", default=str(native) if native.is_file() else "opencode",
                        help="native executable (default: ~/.opencode/bin/opencode or opencode on PATH)")
    parser.add_argument("--plugin", help="GitHub package spec (default: this checkout)")
    parser.add_argument("--profile", action="store_true", help="also apply the bundled shell-first config")
    args = parser.parse_args()
    if not __debug__:
        parser.error("assertions must be enabled; do not use python -O")
    binary = shutil.which(args.opencode)
    if not binary:
        parser.error(f"executable not found: {args.opencode}")
    if args.plugin and not re.fullmatch(r"github:0FL01/OCM#[\w./-]+", args.plugin):
        parser.error("expected github:0FL01/OCM#<ref>")
    plugin = args.plugin or str(ROOT)
    # Keep the working tree outside any project or personal configuration in TMPDIR.
    with tempfile.TemporaryDirectory(prefix="ocm-smoke-", dir="/tmp") as temp, \
            ThreadingHTTPServer((HOST, 0), Provider) as mock:
        home = Path(temp)
        mock.requests = []
        mock.delivered = threading.Event()
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        try:
            settings = config(plugin, mock.server_port)
            if args.profile:
                profile = json.loads((ROOT / "config/shell-first.jsonc").read_text())
                settings["plugins"].extend(profile.pop("plugins")[1:])
                settings.update(profile)
            with opencode(Path(binary).absolute(), home, settings) as post:
                exercise(post, mock, home)
        finally:
            mock.shutdown()
    print(f"PASS: tools, meter, anchored append, parallel shells, exclude/restore, transient retries, rollback, manual + automatic compaction prefixes and archive ({plugin})")


if __name__ == "__main__":
    main()
