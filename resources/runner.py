"""Run one requested case. The extension supplies data through stdin, never Python expressions."""
import contextlib
from collections import deque
import io
import json
import os
from pathlib import Path
import re
import sys
import time
import traceback

sys.path.insert(0, str(Path(__file__).parent))
from support import _load_source, _resolve, _check_args, _json_value, _OutputLimit
sys.path.pop(0)
sys.modules.pop('support', None)


class Capture(io.StringIO):
    def write(self, text):
        if self.tell() < 4096:
            super().write(text[:4096 - self.tell()])
        return len(text)


_SENSITIVE = re.compile(r'password|passwd|token|secret|credential|private|key|auth|cookie|密码|密钥', re.I)


def local_summary(frame):
    """Read only built-in scalars and sizes, never call a project object's repr."""
    result = {}
    values = frame.f_locals
    for name in frame.f_code.co_varnames[:32]:
        if name not in values or _SENSITIVE.search(name):
            continue
        value = values[name]
        kind = type(value)
        if value is None or kind is bool or kind is float or (kind is int and value.bit_length() < 64):
            result[name] = repr(value)
        elif kind in (str, bytes, list, tuple, set, dict):
            result[name] = kind.__name__ + ' · 长度 ' + str(len(value))
    return result


def execute(request):
    # Preserve the editor's path, including symlinked workspace roots.
    path = os.path.abspath(request['file'])
    target, case = request['target'], request['sample']
    trace = deque(maxlen=80)
    active = {}
    last_return = None
    overflow = False
    out, err = Capture(), Capture()
    report = {}
    phase = 'import'
    start = time.monotonic()

    def record(frame, event, arg):
        nonlocal last_return, overflow
        if frame.f_code.co_filename != path:
            return None
        if event not in ('line', 'return'):
            return record
        track = request.get('showLocals', True) and frame.f_code.co_name == target['name']
        if track:
            values = local_summary(frame)
            previous = active.pop(frame, None)
            if previous:
                step, before = previous
                step['changes'] = [name[:36] + ' = ' + val for name, val in values.items()
                                   if before.get(name) != val][:4]
        if event == 'line':
            if len(trace) == trace.maxlen:
                overflow = True
            step = {'line': frame.f_lineno}
            trace.append(step)
            if track:
                active[frame] = (step, values)
        if event == 'return' and frame.f_code.co_name == target['name']:
            last_return = frame.f_lineno
        return record

    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            module = _load_source(path)
            phase = 'setup'
            obj = getattr(module, target['owner']) if target.get('owner') else module
            if target.get('instance'):
                obj = obj(*case.get('initArgs', []), **case.get('initKwargs', {}))
            fn = getattr(obj, target['name'])
            if not callable(fn):
                raise TypeError('所选属性不可调用')
            _check_args(fn, *case['args'], **case.get('kwargs', {}))
            phase = 'call'
            sys.settrace(record)
            try:
                result = _resolve(fn(*case['args'], **case.get('kwargs', {})))
            finally:
                sys.settrace(None)
            phase = 'result'
            actual = _json_value(result)
            if len(json.dumps(actual, allow_nan=False)) > 65536:
                raise ValueError('结果过大，无法完整比较')
            report['actual'] = {'value': actual}
        except BaseException as exc:
            frames = traceback.extract_tb(exc.__traceback__)[-20:]
            report.update(phase=phase, message=str(exc)[:2000],
                          frames=[{'file': f.filename, 'line': f.lineno,
                                   'name': f.name, 'code': (f.line or '')[:240]} for f in frames
                                  if f.filename not in (__file__, str(Path(__file__).with_name('support.py')))])
            if phase == 'call' and isinstance(exc, Exception) and not isinstance(exc, _OutputLimit):
                report['actual'] = {'raises': type(exc).__name__}
            else:
                report['problem'] = type(exc).__name__
    report.update(stdout=out.getvalue(), stderr=err.getvalue(), trace=[step['line'] for step in trace],
                  changes={i: step['changes'] for i, step in enumerate(trace) if step.get('changes')},
                  truncated=overflow, returned=last_return, ms=round((time.monotonic()-start)*1000))
    return report


if __name__ == '__main__':
    request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    sys.stdin = io.StringIO('')
    print('\n' + request['tag'] + json.dumps(execute(request), ensure_ascii=True, allow_nan=False), flush=True)
