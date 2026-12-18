#!/usr/bin/env python3
"""End-to-end checks for this fork against the local `pi` (no Docker).

usage: python3 tests/local_e2e.py [scenario ...]

Each scenario starts tests/mock_llm.py, runs the installed `pi` with `-e extension/oppi.ts`
against a temporary agent dir, and checks what the model saw and what the tools did.
"""
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / "extension" / "oppi.ts"
PI = os.environ.get("OPPI_TEST_PI", "pi")
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="


def free_port():
    s = socket.socket()
    s.bind(("", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def bash(command, timeout=None):
    args = {"command": command}
    if timeout is not None:
        args["timeout"] = timeout
    return {"name": "bash", "arguments": args}


def edit(path, edits):
    return {"name": "edit", "arguments": {"path": path, "edits": edits}}


def text_of(result):
    if isinstance(result, str):
        return result
    if isinstance(result, list):
        return "\n".join(b.get("text", "") for b in result if isinstance(b, dict) and b.get("type") == "text")
    return json.dumps(result)


def wait_port(port):
    deadline = time.time() + 5
    while time.time() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), 0.2).close()
            return
        except OSError:
            time.sleep(0.05)
    raise RuntimeError(f"mock server on {port} did not start")


def run_scenario(name, turns, setup=None, env=None, run_timeout=40, post=None):
    tmp = Path(tempfile.mkdtemp(prefix=f"oppi-{name}-"))
    TMP_DIRS.append(tmp)
    agent = tmp / "agent"
    project = tmp / "project"
    out = tmp / "out"
    requests = tmp / "requests"
    agent.mkdir()
    project.mkdir()
    (agent / "APPEND_SYSTEM.md").write_text("FORK_APPEND_MARKER: keep the operator addendum.\n")
    (project / "AGENTS.md").write_text("# probe\nFORK_AGENTS_MARKER\n")
    skill = agent / "skills" / "fork-probe"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: fork-probe\ndescription: Marker skill for the fork probe.\n---\n\n# probe\n")
    if setup:
        subprocess.run(["bash", "-c", setup], cwd=project, check=True)
    port = free_port()
    models = {
        "providers": {
            "mock": {
                "baseUrl": f"http://127.0.0.1:{port}/v1",
                "apiKey": "MOCK_KEY",
                "api": "openai-completions",
                "models": [{"id": "mock", "contextWindow": 200000, "maxTokens": 8000, "input": ["text"], "compat": {"supportsDeveloperRole": False}}],
            }
        }
    }
    (agent / "models.json").write_text(json.dumps(models))
    (tmp / "script.json").write_text(json.dumps(turns))
    mock = subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_llm.py"), str(port), str(tmp / "script.json"), str(requests)])
    try:
        wait_port(port)
        env_ = os.environ.copy()
        env_["PI_CODING_AGENT_DIR"] = str(agent)
        env_["OPPI_OUTPUT_DIR"] = str(out)
        env_.update(env or {})
        cmd = [
            PI, "--print", "--mode", "json", "--no-session", "--approve", "--no-extensions", "--no-mcp", "--offline",
            "--no-skills", "--skill", str(skill), "--provider", "mock", "--model", "mock", "-e", str(EXT), "--", "Do the task.",
        ]
        started = time.time()
        proc = subprocess.run(cmd, cwd=project, env=env_, capture_output=True, text=True, timeout=run_timeout)
        elapsed = time.time() - started
    finally:
        mock.terminate()
        try:
            mock.wait(timeout=2)
        except subprocess.TimeoutExpired:
            mock.kill()
    reqs = [json.loads(p.read_text()) for p in sorted(requests.glob("req-*.json"))]
    return dict(tmp=tmp, project=project, out=out, proc=proc, elapsed=elapsed, reqs=reqs)


def tool_results(req):
    return [m.get("content") for m in req.get("messages", []) if m.get("role") == "tool"]


def system_prompt(req):
    msgs = [m for m in req.get("messages", []) if m.get("role") == "system"]
    return "\n".join(m.get("content", "") if isinstance(m.get("content"), str) else text_of(m.get("content")) for m in msgs)


def cleanup_port(port):
    subprocess.run(["pkill", "-f", f"http.server {port}"], capture_output=True)


SCENARIOS = {}
TMP_DIRS = []


def scenario(fn):
    SCENARIOS[fn.__name__] = fn
    return fn


@scenario
def prompt_keeps_pi_layers():
    r = run_scenario("prompt", [{"content": "done"}])
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    req = r["reqs"][0]
    sp = system_prompt(req)
    for marker in ("FORK_APPEND_MARKER", "FORK_AGENTS_MARKER", "fork-probe", "Pi documentation", "You are powered by the model mock"):
        assert marker in sp, f"system prompt lost {marker!r}"
    assert "You are oppi" not in sp, "system prompt was replaced by oppi"
    for guideline in (
        "Use read to examine files instead of cat, head, or sed.",
        "Use read to view a whole section at once",
        "Use bash with a larger timeout (seconds)",
        "Use bash for tests and builds in the foreground",
        "Use bash background jobs",
        "make the read and bash calls together in one response",
    ):
        assert guideline in sp, f"missing prompt guideline {guideline!r}"
    tools = {t["function"]["name"]: t["function"] for t in req["tools"]}
    assert "Stopped after 300s unless timeout is set" in tools["bash"]["description"]
    assert "returned with its path" in tools["read"]["description"]
    assert "New lines" in tools["read"]["description"] or "new lines" in tools["edit"]["description"]


@scenario
def hang_no_timeout():
    r = run_scenario("hang", [{"tool_calls": [bash("echo begin; sleep 400")]}, {"content": "done"}], env={"OPPI_BASH_TIMEOUT": "2"})
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    assert r["elapsed"] < 20, f"run took {r['elapsed']:.1f}s"
    text = text_of(tool_results(r["reqs"][-1])[0])
    assert "begin" in text and "timed out after 2.0s" in text, text


@scenario
def bg_timeout_keeps_bg():
    port = free_port()
    try:
        r = run_scenario(
            "bgtimeout",
            [
                {"tool_calls": [bash(f"nohup python3 -m http.server {port} > /tmp/oppi-bg-{port}.log 2>&1 &\nsleep 60", timeout=2)]},
                {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' localhost:{port}; echo")]},
                {"content": "done"},
            ],
            env={"OPPI_BASH_TIMEOUT": "2"},
        )
        assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
        results = [text_of(x) for x in tool_results(r["reqs"][-1])]
        assert "timed out after 2.0s" in results[0], results
        assert "200" in results[1], f"background server did not survive timeout: {results}"
    finally:
        cleanup_port(port)


@scenario
def bg_no_redirect_survives_return():
    port = free_port()
    try:
        r = run_scenario(
            "bgreturn",
            [
                {"tool_calls": [bash(f"python3 -m http.server {port} &\nsleep 0.5; echo started")]},
                {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' localhost:{port}; echo")]},
                {"content": "done"},
            ],
        )
        assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
        results = [text_of(x) for x in tool_results(r["reqs"][-1])]
        assert "started" in results[0], results
        assert "200" in results[1], f"background server did not survive the call: {results}"
    finally:
        cleanup_port(port)


@scenario
def long_output_keeps_head_and_tail():
    r = run_scenario(
        "long",
        [{"tool_calls": [bash("echo 'FIRST: error: missing header foo.h'; seq 1 60000; echo 'LAST: Traceback: ValueError'; exit 2")]}, {"content": "done"}],
    )
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    text = text_of(tool_results(r["reqs"][-1])[0])
    assert "FIRST: error: missing header foo.h" in text, text[:500]
    assert "LAST: Traceback: ValueError" in text, text[-500:]
    assert "chars omitted" in text
    m = re.search(r"Full output \(\d+ lines\): ([^\s]+?)\. Search it", text)
    assert m, text[-1000:]
    full = Path(m.group(1))
    assert full.exists() and "30000" in full.read_text(), f"full output missing at {full}"


@scenario
def progress_bar_collapsed():
    r = run_scenario(
        "progress",
        [{"tool_calls": [bash("for i in $(seq 1 200); do printf '\\rdownloading %d%%' $i; done; printf '\\nfinished\\n'")]}, {"content": "done"}],
    )
    assert r["proc"].returncode == 0
    text = text_of(tool_results(r["reqs"][-1])[0])
    assert "\r" not in text, repr(text[:200])
    assert "downloading 200%" in text and "downloading 1%" not in text, text[:300]


@scenario
def edit_result_and_failure_hints():
    setup = "printf 'def add(a, b):\\n    return a - b\\n\\n\\ndef mul(a, b):\\n    return a + b\\n' > m.py"
    turns = [
        {"tool_calls": [edit("m.py", [{"oldText": "return a - b", "newText": "return a + b"}, {"oldText": "return a + b\n", "newText": "return a * b\n"}])]},
        {"tool_calls": [edit("m.py", [{"oldText": "def add(a, b):\n    return a - b", "newText": "def add(a, b):\n    return a - c"}])]},
        {"content": "done"},
    ]
    r = run_scenario("edit", turns, setup=setup)
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    results = [text_of(x) for x in tool_results(r["reqs"][-1])]
    assert "Edited m.py (2 replacements). New lines:" in results[0], results[0]
    assert "return a * b" in results[0], results[0]
    assert "return a - b" not in results[0], "removed lines should not be in the compact result"
    assert "edits[0] not found" in results[1], results[1]
    assert "unchanged" in results[1], results[1]
    assert "Closest lines (1/2" in results[1], results[1]
    assert "return a + b" in results[1], results[1]
    assert (r["project"] / "m.py").read_text() == "def add(a, b):\n    return a + b\n\n\ndef mul(a, b):\n    return a * b\n"


@scenario
def aliases_read_edit_bash_write():
    setup = "printf 'x = 1\\n' > a.py"
    turns = [
        {"tool_calls": [{"name": "read", "arguments": {"file_path": "a.py"}}]},
        {"tool_calls": [{"name": "edit", "arguments": {"file_path": "a.py", "old_string": "x = 1", "new_string": "x = 2"}}]},
        {"tool_calls": [{"name": "bash", "arguments": {"cmd": "cat a.py"}}]},
        {"tool_calls": [{"name": "write", "arguments": {"file_path": "new/f.txt", "text": "a\nb\n"}}]},
        {"content": "done"},
    ]
    r = run_scenario("aliases", turns, setup=setup)
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    results = [text_of(x) for x in tool_results(r["reqs"][-1])]
    assert "x = 1" in results[0], results[0]
    assert "Edited a.py (1 replacement)" in results[1], results[1]
    assert "x = 2" in results[2], results[2]
    assert "Wrote new/f.txt (2 lines, 4 bytes)" in results[3], results[3]
    assert (r["project"] / "a.py").read_text() == "x = 2\n"
    assert (r["project"] / "new" / "f.txt").read_text() == "a\nb\n"


@scenario
def missing_argument_names_params():
    r = run_scenario("missing", [{"tool_calls": [{"name": "read", "arguments": {"pathh": "x"}}]}, {"tool_calls": [{"name": "bash", "arguments": {}}]}, {"content": "done"}])
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    results = [text_of(x) for x in tool_results(r["reqs"][-1])]
    assert 'read: missing required argument "path"' in results[0] and "offset" in results[0], results[0]
    assert 'bash: missing required argument "command"' in results[1] and "timeout" in results[1], results[1]


@scenario
def image_read_names_file():
    png_path = "/tmp/oppi-e2e-chart.png"
    Path(png_path).write_bytes(base64.b64decode(PNG))
    r = run_scenario("image", [{"tool_calls": [{"name": "read", "arguments": {"path": png_path}}]}, {"content": "done"}])
    assert r["proc"].returncode == 0, r["proc"].stderr[-2000:]
    results = tool_results(r["reqs"][-1])
    joined = text_of(results[-1])
    assert f"Image {png_path} [image/png]" in joined, joined[:300]


def main():
    names = sys.argv[1:] or list(SCENARIOS)
    failed = 0
    for name in names:
        TMP_DIRS.clear()
        try:
            SCENARIOS[name]()
            print(f"PASS {name}")
        except Exception as e:
            failed += 1
            print(f"FAIL {name}: {e}")
        for d in TMP_DIRS:
            shutil.rmtree(d, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
