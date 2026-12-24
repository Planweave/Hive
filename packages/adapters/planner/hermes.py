"""One isolated Hermes turn. No user tools, memory, or persistent agent state."""
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def codex(request, record):
    bins = Path.home().glob('Library/Application Support/orca/agent-runtimes/codex/*/bin/codex')
    cli = max(bins, key=lambda f: f.stat().st_mtime, default=shutil.which('codex'))
    if not cli:
        raise RuntimeError('CODEX_MISSING')
    Path('schema.json').write_text(json.dumps(request['schema']))
    cmd = [cli, 'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
           '--sandbox', 'read-only', '-c', 'features.shell_tool=false',
           '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
           '-m', request['model'], '--json', '--output-schema', 'schema.json', '-o', 'out.json', '-']
    result = subprocess.run(cmd, input=request['prompt'], text=True, capture_output=True, timeout=180)
    # Process usage independently of final answer parsing. A failed turn can
    # have a perfectly valid bill. Only the CLI event stream supplies it.
    invalid_event = False
    tool_used = False
    for line in result.stdout.splitlines():
        try:
            event = json.loads(line)
            if event['type'] == 'thread.started':
                record['session'] = event['thread_id']
            if event['type'] == 'turn.completed':
                usage = event.get('usage') or {}
                known = {k: usage[k] for k in ('input_tokens', 'cached_input_tokens', 'output_tokens')
                         if k in usage and type(usage[k]) is int and 0 <= usage[k] <= 9007199254740991}
                if known:
                    record['usage'] = known
            if event.get('item', {}).get('type') in ('command_execution', 'web_search', 'mcp_tool_call'):
                tool_used = True
        except (ValueError, KeyError, AttributeError, TypeError):
            invalid_event = True
    if result.returncode:
        if any(s in (result.stderr + result.stdout).lower() for s in ('rate limit', 'usage limit', '429')):
            raise RuntimeError('RATE_LIMIT')
        raise RuntimeError('CODEX_FAILED')
    if tool_used:
        raise RuntimeError('UNEXPECTED_TOOL')
    if invalid_event:
        raise RuntimeError('HERMES_FAILED')
    return dict(value=json.loads(Path('out.json').read_text()), **record)


def turn(request, record):
    os.environ.update(HERMES_HOME=str(Path.cwd() / 'state'), HERMES_SKIP_UPDATE_CHECK='1')
    from run_agent import AIAgent
    key = secrets.token_hex(32)
    state = {}

    class Bridge(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path != '/v1/chat/completions' or self.headers.get('Authorization') != 'Bearer ' + key:
                return self.send_error(403)
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if not any(m['role'] == 'user' and request['prompt'] in str(m['content']) for m in body['messages']):
                return self.send_error(400)
            if not state:
                try:
                    state['result'] = codex(request, record)
                except Exception as exc:
                    state['error'] = exc
            content = json.dumps(state.get('result', {}).get('value', {}), ensure_ascii=False)
            common = dict(id='chatcmpl-hive', created=int(time.time()), model=request['model'])
            message = dict(role='assistant', content=content)
            mime = 'application/json'
            payload = json.dumps(dict(**common, object='chat.completion',
                                      choices=[dict(index=0, message=message, finish_reason='stop')]))
            if body.get('stream'):
                mime = 'text/event-stream'
                def chunk(delta, reason):
                    return 'data: ' + json.dumps(dict(**common, object='chat.completion.chunk',
                        choices=[dict(index=0, delta=delta, finish_reason=reason)])) + '\n\n'
                payload = chunk(message, None) + chunk({}, 'stop') + 'data: [DONE]\n\n'
            data = payload.encode()
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with HTTPServer(('127.0.0.1', 0), Bridge) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            agent = AIAgent(model='hive-codex', provider='custom', api_key=key,
                            base_url=f'http://127.0.0.1:{server.server_port}/v1',
                            enabled_toolsets=[], max_iterations=2, quiet_mode=True,
                            skip_context_files=True, skip_memory=True, platform='api_server')
            agent.tools = []
            agent._spawn_background_review = lambda *args, **kw: None
            response = agent.run_conversation(user_message=request['prompt'])
            if 'error' in state:
                raise state['error']
            if json.loads(response['final_response']) != state['result']['value']:
                raise RuntimeError('HERMES_MISMATCH')
            return state['result']
        finally:
            server.shutdown()


if __name__ == '__main__':
    record = dict(session=None, usage=None, cost=None)
    try:
        request = json.load(sys.stdin)
        record['model'] = request['model']
        output = turn(request, record)
    except subprocess.TimeoutExpired:
        output = dict(error='TIMEOUT')
    except Exception as exc:
        allowed = ('CODEX_MISSING', 'CODEX_FAILED', 'RATE_LIMIT', 'UNEXPECTED_TOOL', 'HERMES_MISMATCH')
        output = dict(error=str(exc) if str(exc) in allowed else 'HERMES_FAILED')
    if 'error' in output:
        output.update(record)
    Path('result.json').write_text(json.dumps(output))
