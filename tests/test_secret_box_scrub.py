import base64
import json
import os
import random
import shlex
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import quote

import pytest

from secret_box_entry import load_helper as load_module

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "mods/secret-box/claude/bin/secret-box"
ENTRY = ROOT / "tests/secret_box_entry.py"
ORACLE_TS = ROOT / "mods/secret-box/claude/hooks/scrub.oracle.ts"

SAMPLES = [
    "tok_AbC123xyz",
    "pass phrase with \"quotes\" and 'single'",
    "user:p@ss!w0rd*(x)~'#%&=+/?",
    "pässwörd-ü☃",
    "emoji-\U0001f600-token",
    "  padded-secret-value \t\n",
    "dGhpcyBpcyBhIGZha2Uga2V5IHRoYXQgaXMgNDA=",
    "short",
    "a&b<c>d/e f g-ü",
    " nbsp　wide-trim﻿",
]


def run(tmp_path, *args, secrets=None, backend=None):
    store = tmp_path / "store.json"
    if secrets is not None:
        store.write_text(json.dumps(secrets))
    env = dict(os.environ, SECRET_BOX_TEST_STORE=str(backend or store))
    return subprocess.run([sys.executable, str(ENTRY), *args], env=env, capture_output=True)


def test_forms_match_typescript(tmp_path):
    bun = shutil.which("bun")
    if bun is None:
        if os.environ.get("MODS_REQUIRE_BUN") == "1":
            pytest.fail("bun is required (MODS_REQUIRE_BUN=1) but not found")
        pytest.skip("bun not installed")
    (tmp_path / "samples.json").write_text(json.dumps(SAMPLES))
    (tmp_path / "forms.ts").write_text(
        f"import {{ forms }} from {json.dumps(str(ORACLE_TS))}\n"
        "const v: string[] = JSON.parse(await Bun.file(process.argv[2]!).text())\n"
        "console.log(JSON.stringify(Object.fromEntries(v.map((s) => [s, forms(s).sort()]))))\n"
    )
    p = subprocess.run(
        [bun, str(tmp_path / "forms.ts"), str(tmp_path / "samples.json")],
        capture_output=True,
        text=True,
    )
    assert p.returncode == 0, p.stderr
    ts = json.loads(p.stdout)
    sb = load_module()
    for value in SAMPLES:
        assert set(sb.forms(value)) == set(ts[value]), value[:3]


def test_short_value_has_no_forms():
    assert load_module().forms("short") == []


SCRUB_PAIRS = [("alpha", "tok_AbC123xyz"), ("beta", "pässwörd-ü☃"), ("gamma", "user:p@ss w0rd")]
STREAM = (
    b"x tok_AbC123xyz y " + base64.b64encode(b"tok_AbC123xyz") + b" "
    + quote("user:p@ss w0rd").encode() + b" p\xc3\xa4ssw\xc3\xb6rd-\xc3\xbc\xe2\x98\x83 "
    + b"user:p@ss w0rd tok_AbC12 end tok_AbC123xyztok_AbC123xyz"
)


def test_stream_equals_whole_sub_for_every_split_and_random_chunks():
    sb = load_module()
    whole = sb.Scrubber(SCRUB_PAIRS)
    expect, _ = whole.scrub(STREAM)
    assert b"tok_AbC123xyz" not in expect and b"{{secret:alpha}}" in expect

    def stream(chunks):
        s = whole.clone()
        return b"".join([s.feed(c) for c in chunks] + [s.flush()])

    for i in range(len(STREAM) + 1):
        assert stream([STREAM[:i], STREAM[i:]]) == expect, i
    rng = random.Random(1)
    for _ in range(200):
        cuts = sorted(rng.sample(range(len(STREAM)), rng.randint(1, 12)))
        parts = [STREAM[a:b] for a, b in zip([0] + cuts, cuts + [len(STREAM)])]
        assert stream(parts) == expect, cuts


def test_shared_form_goes_to_first_name_sorted():
    sb = load_module()
    s = sb.Scrubber([("zeta", "same-value-1"), ("alpha", "same-value-1")])
    assert s.feed(b"same-value-1") + s.flush() == b"{{secret:alpha}}"


@pytest.mark.parametrize("pairs,text,expected", [
    ([("first", "abcdef"), ("second", "defxyz")], "x abcdefxyz y", "x {{secret:first}} y"),
    ([("first", "abcdefghij"), ("second", "cdefgh")], "abcdefghij", "{{secret:first}}"),
    ([("first", "abcdef"), ("second", "uvwxyz")], "abcdefuvwxyz", "{{secret:first}}{{secret:second}}"),
    ([("first", "abcdef"), ("second", "defghi"), ("third", "ghijkl")], "abcdefghijkl", "{{secret:first}}"),
    ([("first", "ababab")], "ababababab", "{{secret:first}}"),
])
def test_overlapping_spans_in_batch_and_every_stream_split(tmp_path, pairs, text, expected):
    sb = load_module()
    data = text.encode()
    for cut in range(len(data) + 1):
        scrub = sb.Scrubber(pairs)
        assert scrub.feed(data[:cut]) + scrub.feed(data[cut:]) + scrub.flush() == expected.encode()
    scrub = sb.Scrubber(pairs)
    assert b"".join(scrub.feed(bytes([b])) for b in data) + scrub.flush() == expected.encode()
    store = tmp_path / "store.json"
    store.write_text(json.dumps(dict(pairs)))
    reply = subprocess.run(
        [sys.executable, str(ENTRY), "scrub"], input=json.dumps([text]), text=True,
        env=dict(os.environ, SECRET_BOX_TEST_STORE=str(store)),
        capture_output=True, check=True,
    )
    names = ["first", "second"] if "{{secret:second}}" in expected else ["first"]
    assert json.loads(reply.stdout)["results"] == [{"text": expected, "names": names}]


VALUE = "tok_AbC/12+xyz=Q"


def exec_scrub(tmp_path, script, secrets=None, **kw):
    return run(tmp_path, "exec", "--scrub", "--", script, secrets={"tok": VALUE} if secrets is None else secrets, **kw)


def test_scrub_stdout_and_stderr_all_forms(tmp_path):
    forms = [VALUE, base64.b64encode(VALUE.encode()).decode(), quote(VALUE, safe="")]
    script = "".join(f"printf 'a %s b\\n' {shlex.quote(f)}; printf '%s\\n' {shlex.quote(f)} >&2\n" for f in forms)
    p = exec_scrub(tmp_path, script)
    assert p.returncode == 0
    for out in (p.stdout, p.stderr):
        assert out.count(b"{{secret:tok}}") == 3 and VALUE.encode() not in out


def test_scrub_value_split_across_writes(tmp_path):
    a, b = VALUE[:7], VALUE[7:]
    script = f"printf %s {a}; sleep 0.3; printf '%s\\n' {shlex.quote(b)}; printf %s {a} >&2; sleep 0.3; printf '%s\\n' {shlex.quote(b)} >&2"
    p = exec_scrub(tmp_path, script)
    assert p.stdout == b"{{secret:tok}}\n" and p.stderr == b"{{secret:tok}}\n"


def test_scrub_passes_exit_code_and_runs_placeholder(tmp_path):
    assert exec_scrub(tmp_path, "exit 7").returncode == 7
    p = exec_scrub(tmp_path, "printf '%s\\n' {{secret:tok}}")
    assert p.stdout == b"{{secret:tok}}\n"


def test_scrub_retains_command_values_when_the_command_removes_them(tmp_path):
    store = tmp_path / "store.json"
    p = exec_scrub(tmp_path, f"rm {shlex.quote(str(store))}; printf '%s' {{{{secret:tok}}}}")
    assert p.returncode == 0
    assert p.stdout == b"{{secret:tok}}"
    assert not store.exists()


def test_scrub_covers_an_injected_value_when_the_second_read_answers_nothing(tmp_path):
    marker = tmp_path / "ran"
    p = exec_scrub(tmp_path, f"touch {marker}; printf '%s' {{{{secret:tok}}}}", secrets={"tok": [VALUE, None]})
    assert p.returncode == 0 and marker.exists()
    assert p.stdout == b"{{secret:tok}}"


def test_scrub_covers_the_old_and_the_new_value_after_a_rotation(tmp_path):
    new = "rotated-Value/99"
    script = f"printf '%s|%s' {{{{secret:tok}}}} {shlex.quote(new)}"
    p = exec_scrub(tmp_path, script, secrets={"tok": [VALUE, new], "other": "another-stored-value"})
    assert p.returncode == 0
    assert p.stdout == b"{{secret:tok}}|{{secret:tok}}"
    p = exec_scrub(tmp_path, "printf '%s' another-stored-value", secrets={"tok": [VALUE, new], "other": "another-stored-value"})
    assert p.stdout == b"{{secret:other}}"


@pytest.mark.parametrize("value,rendered", [
    ("a&b<c>d/e-xyz", "a\\u0026b\\u003cc\\u003ed/e-xyz"),
    ("a&b<c>d/e-xyz", "a\\u0026b\\u003Cc\\u003Ed/e-xyz"),
    ("a&b<c>d/e-xyz", "a&b<c>d\\/e-xyz"),
    ("a&b<c>d/e-xyz", "a\\u0026b\\u003Cc\\u003Ed\\/e-xyz"),
    ("ü line -xyz", "ü\\u2028line\\u2029-xyz"),
    ("ü line -xyz", "\\u00fc\\u2028line\\u2029-xyz"),
    ("pässwörd/123", "p\\u00e4ssw\\u00f6rd\\/123"),
])
def test_html_safe_and_slash_escaped_json_forms_are_scrubbed(value, rendered):
    sb = load_module()
    clean, names = sb.Scrubber([("tok", value)]).scrub(f'{{"k": "{rendered}"}}'.encode())
    assert clean == b'{"k": "{{secret:tok}}"}' and names == {"tok"}


def test_scrub_signal_death_is_128_plus_signal(tmp_path):
    assert exec_scrub(tmp_path, "kill -TERM $$").returncode == 128 + 15


def test_scrub_missing_secret_exits_3(tmp_path):
    marker = tmp_path / "ran"
    p = exec_scrub(tmp_path, f"touch {marker}; echo {{{{secret:nope}}}}")
    assert p.returncode == 3 and not marker.exists()


def test_scrub_fails_closed_when_backend_cannot_load(tmp_path):
    marker = tmp_path / "ran"
    p = run(tmp_path, "exec", "--scrub", "--", f"touch {marker}", backend=tmp_path)
    assert p.returncode == 5 and not marker.exists()
    assert b"(fail closed)" in p.stderr


def test_short_value_is_not_scrubbed(tmp_path):
    p = exec_scrub(tmp_path, "echo abc12", secrets={"tok": "abc12"})
    assert p.stdout == b"abc12\n"


def test_exec_without_the_scrub_flag_scrubs_too(tmp_path):
    p = run(tmp_path, "exec", "--", "printf '%s\\n' {{secret:tok}}", secrets={"tok": VALUE})
    assert p.returncode == 0 and p.stdout == b"{{secret:tok}}\n"
    assert run(tmp_path, "exec", "--scrub", "x").returncode == 1


def test_scrub_returns_when_a_background_child_keeps_the_pipes_open(tmp_path):
    started = time.monotonic()
    p = subprocess.run(
        [sys.executable, str(ENTRY), "exec", "--scrub", "--", "sleep 30 & echo started"],
        env=dict(os.environ, SECRET_BOX_TEST_STORE=str(tmp_path / 's.json')),
        capture_output=True,
        timeout=20,
    )
    assert p.stdout == b"started\n"
    assert time.monotonic() - started < 10


def test_scrub_forwards_sigterm_to_the_command(tmp_path):
    marker = tmp_path / "ran"
    env = dict(os.environ, SECRET_BOX_TEST_STORE=str(tmp_path / 's.json'))
    script = f"trap 'echo got > {marker}; exit 7' TERM; echo ready; while :; do sleep 0.1; done"
    proc = subprocess.Popen([sys.executable, str(ENTRY), "exec", "--scrub", "--", script], env=env, stdout=subprocess.PIPE)
    assert proc.stdout.readline() == b"ready\n"
    proc.send_signal(signal.SIGTERM)
    assert proc.wait(timeout=10) == 7
    assert marker.read_text() == "got\n"


# The wrapper sends itself the signal while the command starts, before Popen returns.
SIGNAL_DURING_START = """
import os, signal, subprocess, sys
sys.path.insert(0, sys.argv[1])
import secret_box_entry
signal.signal(int(sys.argv[2]), signal.SIG_DFL)  # a background job starts with SIGINT ignored
real = subprocess.Popen
def popen(*args, **kwargs):
    proc = real(*args, **kwargs)
    os.kill(os.getpid(), int(sys.argv[2]))
    return proc
subprocess.Popen = popen
sys.exit(secret_box_entry.main(["exec", "--", "sleep 20"]))
"""


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT, signal.SIGHUP])
def test_a_signal_during_the_start_reaches_the_command(tmp_path, sig):
    env = dict(os.environ, SECRET_BOX_TEST_STORE=str(tmp_path / "s.json"))
    argv = [sys.executable, "-c", SIGNAL_DURING_START, str(ENTRY.parent), str(int(sig))]
    res = subprocess.run(argv, env=env, capture_output=True, timeout=10)
    assert res.returncode == 128 + sig, res.stderr


def test_an_ignored_signal_stays_ignored_for_the_command(tmp_path):
    env = dict(os.environ, SECRET_BOX_TEST_STORE=str(tmp_path / "s.json"))
    # $PPID is secret-box, which must not end either
    argv = [sys.executable, str(ENTRY), "exec", "--", "kill -HUP $PPID; kill -HUP $$; sleep 0.2; echo alive"]
    res = subprocess.run(["sh", "-c", "trap '' HUP; exec \"$@\"", "sh", *argv], env=env, capture_output=True, timeout=10)
    assert (res.returncode, res.stdout) == (0, b"alive\n")
