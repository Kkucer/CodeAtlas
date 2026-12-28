# Python 3.9+
import asyncio
import importlib.util
import inspect
import math
from pathlib import Path
import sys


def _load_source(source):
    """从测试文件的相对位置加载源码，兼容包内导入。"""
    path = Path(source).absolute()
    parent = path.parent
    parts = [] if path.name == '__init__.py' else [path.stem]
    while parent != parent.parent and (parent / '__init__.py').is_file():
        parts.insert(0, parent.name)
        parent = parent.parent
    for directory in (path.parent, parent):
        if str(directory) not in sys.path:
            sys.path.insert(0, str(directory))
    name = '.'.join(parts)
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError('无法加载 ' + str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _check_args(fn, /, *args, **kwargs):
    # 区分参数传错和函数内部抛出的 TypeError。
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return
    sig.bind(*args, **kwargs)


class _OutputLimit(Exception):
    pass


def _resolve(result):
    """取出异步函数与生成器的结果，普通返回值直接透传。"""
    if inspect.isawaitable(result):
        return asyncio.run(result)
    if inspect.isasyncgen(result):
        async def collect():
            values = []
            async for item in result:
                if len(values) >= 10000:
                    raise _OutputLimit('生成器输出超过 10000 项')
                values.append(item)
            return values
        return asyncio.run(collect())
    if inspect.isgenerator(result):
        values = []
        for item in result:
            if len(values) >= 10000:
                raise _OutputLimit('生成器输出超过 10000 项')
            values.append(item)
        return values
    return result


def _json_value(value, depth=0):
    if depth > 20:
        raise ValueError('返回结果嵌套超过 20 层')
    if isinstance(value, (list, tuple)):
        return [_json_value(x, depth + 1) for x in value]
    if isinstance(value, dict):
        if not all(isinstance(key, str) for key in value):
            raise TypeError('仅支持字符串键的字典')
        return {k: _json_value(v, depth + 1) for k, v in value.items()}
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError('不能比较无穷大或 NaN')
    if isinstance(value, (int, float)) and abs(value) > 9007199254740991:
        raise OverflowError('数字超出安全比较范围')
    if value is not None and not isinstance(value, (int, float, str, bool)):
        raise TypeError('无法比较 ' + type(value).__name__ + '，请返回 JSON 可表示的数据')
    return value
