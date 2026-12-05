#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydromodel / model_info —— 模型目录与依赖体检（specs/15 §2.1）。

信封协议（specs/01-envelope §3.2）
================================
请求：``argv[1]`` 是 JSON 文件路径::

    {"schemaVersion": 1, "operation": "model_info",
     "params": {"op": "list" | "describe" | "check", "model": "xaj"},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**；诊断写 stderr，stdout 保持干净。

为什么直连子模块而不走 `hydromodel` 顶层包
==========================================
`hydromodel/__init__.py` 用 try/except 包住 `list_models` 等导出（缺 spotpy 时会
静默消失），还会 reconfigure stdout/stderr 并触碰用户 home 缓存。本脚本只 import
`hydromodel.models.model_dict` 与 `hydromodel.models.model_config` 两个子模块。

语法兼容 3.9：不用 `X | Y` 注解；hydromodel 与 numba 全部惰性 import。
"""

import json
import sys
import time

ENVELOPE_SCHEMA_VERSION = 1

_INPUT_ERROR_CODES = ('INVALID_INPUT',)

# 依赖清单：**按能力入口**列，不按包名。
# - numba 是硬依赖：`models/__init__.py` 无条件导入 dhf 与 SMS_3/LAG_3，它们模块级
#   `from numba import jit`，所以任何 `hydromodel.models.*` 都会连带 import numba；
# - spotpy 是硬依赖：`model_dict.py:15` 模块级 `import spotpy.objectivefunctions`；
# - deap 只服务 GA（`unified_calibrate.py:29-35` 有 try/except），标 optional。
REQUIRED_IMPORTS = (
    ('hydromodel.models.model_dict', False),
    ('hydromodel.models.model_config', False),
    ('numba', False),
    ('spotpy', False),
    ('scipy', False),
    ('hydroutils', False),
    ('deap', True),
)


class HydroError(Exception):
    """分类错误；``main`` 转成失败信封与退出码。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        super(HydroError, self).__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = bool(retryable)
        if exit_code is None:
            exit_code = 2 if code in _INPUT_ERROR_CODES else 1
        self.exit_code = int(exit_code)


def _emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + '\n')
    sys.stdout.flush()


def _emit_failure(code, message, details=None, retryable=False):
    _emit({'ok': False, 'error': {
        'code': code,
        'message': message,
        'retryable': bool(retryable),
        'details': details or {},
    }})


def _diag(text):
    try:
        sys.stderr.write(str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass


def _reconfigure_stdio():
    """把 stdout/stderr 固定成 UTF-8。

    Windows 上子进程 stdout 默认走 locale 编码（cp1252/cp936），信封里的中文
    会直接 UnicodeEncodeError；桥接层虽然设了 PYTHONIOENCODING，用户手工跑脚本
    时没有这个保护，所以在入口自己兜一层。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding='utf-8')
        except (ValueError, OSError):  # 已被替换成不支持 reconfigure 的流
            pass


def main(argv=None):
    _reconfigure_stdio()
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底，绝不让 traceback 进 stdout
        _emit_failure('INTERNAL', '模型目录查询失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': payload['data'],
        'artifacts': [],
        'warnings': payload.get('warnings', []),
    })
    return 0


def _execute(argv):
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 model_info.py <request.json>。')
    request_path = argv[1]
    try:
        with open(request_path, 'r', encoding='utf-8') as handle:
            request = json.load(handle)
    except (OSError, ValueError) as error:
        raise HydroError('INVALID_INPUT', '无法读取请求文件 %s：%s。' % (request_path, error))
    if not isinstance(request, dict):
        raise HydroError('INVALID_INPUT', '请求文件必须是 JSON 对象。')

    params = request.get('params') or {}
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', 'params 必须是对象。')
    op = params.get('op') or 'list'

    if op == 'check':
        return _check()
    if op == 'list':
        return _list()
    if op == 'describe':
        model = params.get('model')
        if not isinstance(model, str) or model.strip() == '':
            raise HydroError('INVALID_INPUT', 'describe 需要 model 参数。')
        return _describe(model.strip())
    raise HydroError('INVALID_INPUT', '未知 op：%r（只支持 list / describe / check）。' % (op,))


def _import_module(name):
    """惰性导入单个模块，返回 (module|None, 错误信息|None)。"""
    try:
        return __import__(name, fromlist=['*']), None
    except Exception as error:  # noqa: BLE001 - 缺包/编译失败都算「不可用」
        return None, '%s: %s' % (type(error).__name__, error)


def _dicts():
    started = time.time()
    module, problem = _import_module('hydromodel.models.model_dict')
    if module is None:
        raise HydroError(
            'ENV_NOT_READY',
            '率定能力还没装好：导入 hydromodel 失败（%s）。' % problem,
            {'missing': ['hydromodel'], 'hint': '这是可选能力，装法见 specs/15 §3.7。'},
        )
    config_module, config_problem = _import_module('hydromodel.models.model_config')
    if config_module is None:
        raise HydroError(
            'ENV_NOT_READY',
            '导入 hydromodel.models.model_config 失败（%s）。' % config_problem,
            {'missing': ['hydromodel'], 'hint': '环境可能装坏了，重装 hydromodel==0.4.0。'},
        )
    return module, config_module, time.time() - started


def _list():
    module, config_module, seconds = _dicts()
    models = {}
    for name in module.MODEL_DICT:
        models[name] = {'id': name, 'nParams': None}
    for name, cfg in config_module.MODEL_PARAM_DICT.items():
        names = list(cfg.get('param_name') or [])
        if name in models:
            models[name]['nParams'] = len(names)
    ordered = [models[key] for key in module.MODEL_DICT]
    user_losses = (module.list_losses() or {}).get('user_objectives') or []
    return {
        'data': {
            'models': ordered,
            'losses': list(user_losses),
            'importSeconds': round(seconds, 3),
        },
        'warnings': [],
    }


def _describe(model):
    module, config_module, seconds = _dicts()
    if model not in module.MODEL_DICT:
        raise HydroError(
            'INVALID_INPUT',
            '模型 %r 不在上游注册表里。' % model,
            {'available': list(module.MODEL_DICT)},
        )
    config = config_module.MODEL_PARAM_DICT.get(model)
    if config is None:
        return {
            'data': {
                'model': model,
                'calibratable': False,
                'excludedReason': 'no-param-range',
                'parameters': [],
                'importSeconds': round(seconds, 3),
            },
            'warnings': ['该模型没有参数范围表：上游 describe_model 会返回 available=true 但 parameters=null，'
                         '直接调用率定会 KeyError，因此插件不把它列为可率定。'],
        }
    names = list(config.get('param_name') or [])
    ranges = config.get('param_range') or {}
    parameters = []
    for name in names:
        bounds = ranges.get(name)
        if not bounds or len(bounds) != 2:
            raise HydroError(
                'UPSTREAM_ERROR',
                '模型 %s 的参数 %s 缺少合法范围（%r）。' % (model, name, bounds),
                {'model': model, 'parameter': name},
            )
        parameters.append({
            'name': name,
            'min': float(bounds[0]),
            'max': float(bounds[1]),
        })
    return {
        'data': {
            'model': model,
            'calibratable': True,
            'excludedReason': None,
            'parameters': parameters,
            'importSeconds': round(seconds, 3),
        },
        'warnings': [],
    }


def _check():
    imports = []
    missing = []
    for name, optional in REQUIRED_IMPORTS:
        module, problem = _import_module(name)
        ok = module is not None
        imports.append({
            'name': name,
            'ok': ok,
            'optional': optional,
            'problem': None if ok else problem,
        })
        if not ok and not optional:
            missing.append(name)
    return {
        'data': {
            'ready': not missing,
            'imports': imports,
            'missing': missing,
        },
        'warnings': [],
    }


if __name__ == '__main__':
    sys.exit(main())