from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

pytestmark = pytest.mark.integration
ROOT = Path(__file__).resolve().parents[1]
COMMAND = 'f() { :; }; git status'
PERMISSION_MODES = (None, 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions')

# Records what the permission check beneath the guard answers. With PLUGIN_CALL set, it makes the call itself
# and drops the prompt before a model request.
DRIVER = '''
import type { Register } from 'claude-code'
export const register: Register = on => {
  on('classic.PreToolUse', {tool:'Bash'}, async ($, e, next) => {
    const decision = await next(e)
    await $.fs.write((await $.env.get('DECISION_FILE'))!, JSON.stringify(decision))
    return decision
  })
  on('prompt.submit', async ($, e, next) => {
    if (!(await $.env.get('PLUGIN_CALL'))) return next(e)
    const r = await $.tool.call({tool:'Bash',command:COMMAND})
    await $.fs.write((await $.env.get('RESULT_FILE'))!, JSON.stringify(r))
    return {drop:'permission probe complete'}
  }).catch(() => ({drop:'permission probe failed'}))
}
'''.replace('COMMAND})', json.dumps(COMMAND) + '})')


@pytest.fixture
def model() -> Iterator[tuple[str, list[dict]]]:
    """A local stand-in for the API whose model makes one Bash call. Yields its URL and the tool results it got."""
    results: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args: object) -> None:
            pass

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers['content-length'])))
            blocks = [b for m in body['messages'] if isinstance(m['content'], list) for b in m['content']]
            answers = [b for b in blocks if b['type'] == 'tool_result']
            results[:] = answers or results
            call = bool(body.get('tools')) and not answers
            block = {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Bash', 'input': {}} if call else {'type': 'text', 'text': ''}
            delta = (
                {'type': 'input_json_delta', 'partial_json': json.dumps({'command': COMMAND})}
                if call else {'type': 'text_delta', 'text': 'permission probe complete'}
            )
            message = {
                'id': 'msg_1', 'type': 'message', 'role': 'assistant', 'model': body['model'], 'content': [],
                'stop_reason': None, 'stop_sequence': None, 'usage': {'input_tokens': 1, 'output_tokens': 1},
            }
            stop = {'stop_reason': 'tool_use' if call else 'end_turn', 'stop_sequence': None}
            self.send_response(200)
            self.send_header('content-type', 'text/event-stream')
            self.end_headers()
            for event in (
                {'type': 'message_start', 'message': message},
                {'type': 'content_block_start', 'index': 0, 'content_block': block},
                {'type': 'content_block_delta', 'index': 0, 'delta': delta},
                {'type': 'content_block_stop', 'index': 0},
                {'type': 'message_delta', 'delta': stop, 'usage': {'output_tokens': 1}},
                {'type': 'message_stop'},
            ):
                self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f'http://127.0.0.1:{server.server_port}', results
    server.shutdown()
    server.server_close()


def run_claude(tmp_path: Path, url: str, mode: str, permission_mode: str | None, *, plugin_call: bool = False) -> None:
    if shutil.which('claude') is None:
        if os.environ.get('MODS_REQUIRE_CLAUDE'):
            pytest.fail('the claude CLI is required but not installed')
        pytest.skip('claude CLI not installed')
    driver = tmp_path / 'driver'
    (driver / '.claude-plugin').mkdir(parents=True)
    (driver / 'hooks').mkdir()
    (driver / '.claude-plugin/plugin.json').write_text(json.dumps({
        'name': 'permission-driver', 'version': '0.0.1', 'description': 'Permission integration test.',
    }))
    (driver / 'hooks/hooks.json').write_text('{"modules":["./register.ts"]}')
    (driver / 'hooks/register.ts').write_text(DRIVER)
    settings = tmp_path / 'settings.json'
    settings.write_text(json.dumps({'pluginConfigs': {'guard-rules': {'options': {'modeUnparsed': mode}}}}))
    subprocess.run(['git', 'init', '-q', '-b', 'feature/test', str(tmp_path)], check=True)
    command = [
        'claude', '-p', 'permission probe', '--plugin-dir', str(driver),
        '--plugin-dir', str(ROOT / 'mods/guard-rules/claude'), '--settings', str(settings), '--setting-sources', '',
        '--strict-mcp-config', '--allowedTools', 'Bash', '--no-session-persistence',
        '--max-budget-usd', '0.01',
    ]
    if permission_mode:
        command.extend(['--permission-mode', permission_mode])
    run = subprocess.run(
        command, cwd=tmp_path, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
        # Nothing else from the environment: no credentials reach the test, and all requests go to the stand-in.
        env={
            'PATH': os.environ['PATH'], 'HOME': str(tmp_path), 'CLAUDE_CONFIG_DIR': str(tmp_path / 'config'),
            'ANTHROPIC_BASE_URL': url, 'ANTHROPIC_API_KEY': 'test', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1',
            'DECISION_FILE': str(tmp_path / 'decision.json'), 'RESULT_FILE': str(tmp_path / 'result.json'),
            **({'PLUGIN_CALL': '1'} if plugin_call else {}),
        },
    )
    assert run.returncode == 0, run.stdout + run.stderr
    assert 'permission probe complete' in run.stdout, run.stdout + run.stderr


@pytest.mark.parametrize(
    ('mode', 'permission_mode'),
    [('on', None), ('dry', None), ('off', None)] + [('ask', mode) for mode in PERMISSION_MODES],
)
def test_unparsed_call_made_by_a_plugin(
    tmp_path: Path, model: tuple[str, list[dict]], mode: str, permission_mode: str | None,
) -> None:
    run_claude(tmp_path, model[0], mode, permission_mode, plugin_call=True)
    result = json.loads((tmp_path / 'result.json').read_text())
    if mode in ('on', 'ask'):
        # The host asks nobody about a plugin's own call, so `ask` denies it before the permission check.
        assert 'guard-rules: unparsed:' in result.get('deny', ''), result
        assert not (tmp_path / 'decision.json').exists()
    else:
        assert 'deny' not in result, result
        assert 'result' in result, result


@pytest.mark.parametrize('permission_mode', PERMISSION_MODES)
def test_unparsed_call_made_by_the_model_asks(
    tmp_path: Path, model: tuple[str, list[dict]], permission_mode: str | None,
) -> None:
    url, results = model
    run_claude(tmp_path, url, 'ask', permission_mode)
    assert 'guard-rules: unparsed:' in json.loads((tmp_path / 'decision.json').read_text())['ask']
    # Nobody can answer under `-p`, so the request denies.
    assert len(results) == 1, results
    assert results[0].get('is_error') and 'guard-rules: unparsed:' in json.dumps(results[0]['content']), results
