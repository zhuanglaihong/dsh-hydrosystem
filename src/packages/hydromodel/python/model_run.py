#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""率定 / 模拟 / 评估三个动作的 Python 侧实现（specs/15 §2.2–§2.4）。

一个脚本三个 op
===============
``calibrate`` / ``simulate`` / ``evaluate`` 共用同一套「读数据 → 调模型」逻辑，
分成三个脚本只会重复数据通道代码，所以按 ``params["op"]`` 分派。

为什么不用上游 ``UnifiedDataLoader``
===================================
上游 ``hydromodel/datasets/unified_data_loader.py`` 的 ``__init__`` 里调
``open_dataset``（依赖注册表 ``path``，25/27 条是 ``"."``，与「一数据集一子目录」
布局冲突）。插件在 B 域早已裁决绕开它，这里用同一套「按登记表 + ``READER_ALIASES``
直接构造 reader」的通路（复用 ``dataset_ops.py`` 的构造与读取函数，单一实现）。

注入点：``unified_calibrate`` 在 ``UnifiedCalibrator.__init__`` 里
``self.data_loader = UnifiedDataLoader(data_config)`` 然后立刻 ``load_data()``，
因此**替换模块级名字**即可完全绕开，不用改上游源码、不用 monkey-patch 实例。

单位口径（specs/15 §1.4，实测得出）
==================================
模型内部是 **runoff depth（mm / 时间步）**；观测若是 m³/s 必须用流域面积折算。
上游 ``_check_and_convert_units`` 只在「降水单位 ≠ 流量单位」时才换算，且
datasource 没有 ``read_area`` 时**只打一行 warning 就原样返回**（静默错）。
所以这里**在进入模型前**就把三条序列统一成 mm/步长，让上游的换算分支永不触发。

语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``；第三方包全部惰性 import。
"""

import json
import math
import os
import sys
import tempfile

ENVELOPE_SCHEMA_VERSION = 1

#: 支持的动作。
OPS = ('calibrate', 'simulate', 'evaluate')

#: 可率定模型（与 ``src/packages/hydromodel/models.js`` 的 CALIBRATABLE_MODEL_IDS 同源；
#: 契约测试会逐项比对，漏适配会让用户选到一个脚本认不出的模型）。
CALIBRATABLE_MODELS = (
    'xaj', 'xaj_mz', 'gr1a', 'gr2m', 'gr3j', 'gr4j', 'gr5j', 'gr6j', 'hymod', 'dhf',
)

#: 率定算法（上游没有注册表，这里写死；与 JS 侧 ALGORITHMS 的键一致）。
ALGORITHMS = ('SCE_UA', 'GA', 'scipy')

#: 输入错误 → 退出码 2（与其它脚本一致）。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

#: 目标函数名（用户面）→ 上游 ``resolve_loss_config`` 认的键是 ``obj_func``。
DEFAULT_LOSS = 'NSE'
DEFAULT_WARMUP = 365
MIN_TRAIN_DAYS = 365
MIN_WARMUP_DAYS = 30
MIN_TEST_DAYS = 30

#: 第二位置参数名按模型分派（实测签名，specs/15 §1.6 事实 8）。
_PARAMS_KEYWORD = {'xaj': 'params', 'xaj_mz': 'params'}

#: 体积流量单位 → 1 秒多少 m³/s。
_VOLUME_UNITS = {'m^3/s': 1.0, 'm3/s': 1.0, 'cms': 1.0, 'l/s': 0.001,
                 'ft^3/s': 0.028316846592, 'ft3/s': 0.028316846592, 'cfs': 0.028316846592}

#: 深度单位 → 多少 mm。
_DEPTH_UNITS = {'mm': 1.0, 'cm': 10.0, 'm': 1000.0, 'in': 25.4, 'inch': 25.4, 'inches': 25.4}


class HydroError(Exception):
    """信封里的错误对象（与其它脚本同形）。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = retryable
        self.exit_code = exit_code if exit_code is not None else (
            2 if code in _INPUT_ERROR_CODES else 1
        )


def _diag(message):
    sys.stderr.write('%s\n' % message)


def _emit(data, warnings=None, artifacts=None):
    payload = {
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'ok': True,
        'data': data,
        'artifacts': artifacts or [],
        'warnings': warnings or [],
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')


def _emit_failure(error):
    payload = {
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'ok': False,
        'error': {
            'code': error.code,
            'message': error.message,
            'retryable': bool(error.retryable),
            'details': error.details,
        },
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')


def _require(params, key):
    value = params.get(key)
    if value is None or (isinstance(value, str) and value.strip() == ''):
        raise HydroError('INVALID_INPUT', '缺少参数 %s。' % key)
    return value


def _period(params, key):
    value = _require(params, key)
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise HydroError('INVALID_INPUT', '%s 必须是 [起始日, 结束日]。' % key)
    return [str(value[0]), str(value[1])]


# ----------------------------------------------------------------------
# 数据通道
# ----------------------------------------------------------------------


def _dataset_ops():
    """加载 B 域的 ``dataset_ops.py``（同一插件内的兄弟包，路径固定）。"""
    import importlib.util

    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.abspath(os.path.join(here, '..', '..', 'hydrodataset', 'python', 'dataset_ops.py'))
    if not os.path.exists(path):
        raise HydroError(
            'ENV_NOT_READY',
            '找不到数据域脚本（%s）。' % path,
            {'hint': '插件安装不完整，请重新安装后重试。'},
        )
    spec = importlib.util.spec_from_file_location('_hydromodel_dataset_ops', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _depth_factor(unit, step_hours):
    """把深度/时间单位换成「mm / 时间步」的乘数。"""
    text = str(unit or '').strip().lower().replace(' ', '')
    if text in _DEPTH_UNITS:
        return _DEPTH_UNITS[text]
    for separator in ('/', 'per'):
        if separator in text:
            head, tail = text.split(separator, 1)
            head = head.strip()
            tail = tail.strip()
            if head not in _DEPTH_UNITS:
                break
            scale = _DEPTH_UNITS[head]
            hours = _span_hours(tail)
            if hours is None:
                break
            return scale * (step_hours / hours)
    return None


def _span_hours(text):
    """``h`` / ``3h`` / ``d`` / ``1d`` / ``day`` / ``hours`` → 小时数。"""
    raw = str(text).strip().lower()
    aliases = {'h': 1.0, 'hr': 1.0, 'hrs': 1.0, 'hour': 1.0, 'hours': 1.0,
               'd': 24.0, 'day': 24.0, 'days': 24.0}
    if raw in aliases:
        return aliases[raw]
    digits = ''
    for char in raw:
        if char.isdigit():
            digits += char
        else:
            break
    unit = raw[len(digits):]
    if not digits or unit not in aliases:
        return None
    return float(digits) * aliases[unit]


def _step_hours(times, explicit):
    if explicit:
        return float(explicit)
    if len(times) < 2:
        return 24.0
    try:
        import pandas as pd

        delta = pd.to_datetime(times[1]) - pd.to_datetime(times[0])
        hours = delta.total_seconds() / 3600.0
        return hours if hours > 0 else 24.0
    except Exception:  # pragma: no cover - 时间解析失败按日值兜底
        return 24.0


def _object_values(dataset, name):
    """取出某个变量在唯一对象维上的值（``basin`` / ``station`` / ``STCD`` …）。"""
    import numpy as np

    data = dataset[name]
    for dim in ('basin', 'station', 'STCD', 'gage_id', 'basin_id', 'object_id'):
        if dim in data.dims:
            if data.sizes[dim] != 1:
                raise HydroError(
                    'INVALID_INPUT',
                    '变量 %s 在这一步还有 %d 个对象，率定一次只能一个流域。' % (name, data.sizes[dim]),
                )
            data = data.isel({dim: 0})
            break
    values = np.asarray(data.values, dtype=float).reshape(-1)
    return values, dict(getattr(data, 'attrs', {}) or {})


def _basin_area(obj, params, basin):
    explicit = params.get('basinArea')
    if explicit is not None:
        try:
            return float(explicit)
        except (TypeError, ValueError):
            raise HydroError('INVALID_INPUT', 'basinArea 必须是数字（km²）。')
    try:
        areas = obj.read_area([basin])
        # 上游两种返回形状都见过：Dataset（``data_vars['area']``）与 DataArray。
        if hasattr(areas, 'data_vars'):
            names = list(areas.data_vars)
            if not names:
                return None
            areas = areas[names[0]]
        values = getattr(areas, 'values', areas)
        flat = list(values.flatten()) if hasattr(values, 'flatten') else list(values)
        if flat:
            return float(flat[0])
    except Exception:  # noqa: BLE001 - 上游取不到就是取不到，走统一报错
        pass
    return None


def load_inputs(params):
    """读 prcp / pet / flow 三条序列，统一成 mm/步长（specs/15 §1.4）。"""
    import numpy as np

    reader = _require(params, 'reader')
    uri = _require(params, 'uri')
    basin = _require(params, 'basinId')
    period = _period(params, 'period')
    names = params.get('variables') or {}
    prcp_name = names.get('precipitation') or 'precipitation'
    pet_name = names.get('pet') or 'potential_evapotranspiration'
    flow_name = names.get('streamflow') or 'streamflow'

    ops = _dataset_ops()
    obj = ops._construct_reader({
        'reader': reader,
        'uri': uri,
        'timeUnits': params.get('timeUnits'),
    })
    read_params = {
        'gageIds': [basin],
        'timeRange': period,
        'variables': [prcp_name, pet_name, flow_name],
        'timeUnit': params.get('timeUnit'),
    }
    try:
        raw = ops._series_read_one(read_params, 'read_ts', reader, obj)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游异常类型不可控
        raise HydroError(
            'UPSTREAM_ERROR',
            '读取 %s 的序列失败：%s' % (reader, error),
            {'retryable': True,
             'hint': '先确认 hydro_series read_ts 能读到这三条序列（变量名见数据集说明）。'},
        )

    unit_map = ops._as_unit_map(raw, params.get('timeUnit'))
    if not unit_map:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '数据集 %s 在 %s 没有返回任何数据。' % (reader, '~'.join(period)),
            {'hint': '检查时段是否落在数据范围内；自制数据集还要确认 timeseries/<步长>/ 与 units info。'},
        )
    preferred = params.get('timeUnit')
    dataset = unit_map.get(preferred) if preferred else None
    if dataset is None:
        dataset = unit_map[sorted(unit_map)[0]]
    time_unit = None
    for key, value in unit_map.items():
        if value is dataset:
            time_unit = key
            break

    available = set(dataset.data_vars)
    missing = [name for name in (prcp_name, pet_name, flow_name) if name not in available]
    if missing:
        raise HydroError(
            'INVALID_INPUT',
            '数据集里没有变量 %s。' % '、'.join(missing),
            {'available': sorted(available),
             'hint': '公开数据集用标准化变量名（如 streamflow / precipitation / potential_evapotranspiration）；'
                     '自制数据集用 timeseries/<步长>_units_info.json 里登记的列名。'},
        )

    prcp, prcp_attrs = _object_values(dataset, prcp_name)
    pet, _pet_attrs = _object_values(dataset, pet_name)
    flow, flow_attrs = _object_values(dataset, flow_name)
    times = [str(item)[:19].replace('T', ' ') for item in
             np.asarray(dataset['time'].values).reshape(-1)]
    if not (len(prcp) == len(pet) == len(flow) == len(times)):
        raise HydroError(
            'DATA_PARSING_FAILED',
            '三条序列长度不一致（%d / %d / %d / 时间 %d）。' % (len(prcp), len(pet), len(flow), len(times)),
        )

    step_hours = _step_hours(times, params.get('timeIntervalHours'))
    prcp_scale = _depth_factor(prcp_attrs.get('units') or params.get('prcpUnit'), step_hours)
    pet_scale = _depth_factor(prcp_attrs.get('units') or params.get('petUnit') or
                              prcp_attrs.get('units'), step_hours)
    flow_unit = str(flow_attrs.get('units') or params.get('flowUnit') or '').strip()
    warnings = []

    if prcp_scale is None:
        raise HydroError(
            'UNIT_MISMATCH',
            '降水的单位无法识别（%r）。' % (prcp_attrs.get('units'),),
            {'hint': '先在数据集里把 units 写成 mm/d、mm/h、mm/3h 这类「深度/时间步」形式。'},
        )
    if pet_scale is None:
        warnings.append('蒸散发的单位无法识别，按与降水同单位处理（毫米/步长）。')
        pet_scale = prcp_scale

    if flow_unit.lower() in _VOLUME_UNITS or flow_unit == '' and float(np.nanmax(flow)) > 50.0:
        area = _basin_area(obj, params, basin)
        if not area:
            raise HydroError(
                'UNIT_MISMATCH',
                '流量单位是体积流量（%s），但我拿不到流域面积，无法折算成径流深。' % (flow_unit or 'm^3/s'),
                {'hint': '在登记表的 attributes.csv 里补 area 列，或用 basinArea 参数直接给 km²。'},
            )
        factor = _VOLUME_UNITS.get(flow_unit.lower(), 1.0) * step_hours * 3600.0 / (area * 1e6) * 1000.0
        flow = flow * factor
        warnings.append('观测流量按 %.4g km² 折算成径流深（%.3g mm/步长 per m³/s）。' % (area, factor))
    else:
        flow_scale = _depth_factor(flow_unit, step_hours)
        if flow_scale is None:
            raise HydroError(
                'UNIT_MISMATCH',
                '流量的单位无法识别（%r）。' % (flow_unit,),
                {'hint': '写成 mm/d、mm/h（径流深）或 m^3/s（体积流量）之一。'},
            )
        flow = flow * flow_scale

    prcp = prcp * prcp_scale
    pet = pet * pet_scale

    if np.isnan(prcp).all() or np.isnan(flow).all():
        raise HydroError(
            'DATA_PARSING_FAILED',
            '降水或流量全是缺测，无法率定。',
            {'hint': '先用 hydro_qc check 看这个时段的数据质量。'},
        )

    return {
        'basin': str(basin),
        'times': times,
        'prcp': prcp,
        'pet': pet,
        'flow': flow,
        'timeUnit': time_unit or params.get('timeUnit'),
        'stepHours': step_hours,
        'warnings': warnings,
    }


# ----------------------------------------------------------------------
# 工具函数
# ----------------------------------------------------------------------


def _finite(values):
    import numpy as np

    array = np.asarray(values, dtype=float)
    return array[np.isfinite(array)]


def _metrics(observed, simulated, names):
    """用与 ``hydro_diagnose`` 相同的上游函数算指标（同一口径）。"""
    import numpy as np

    try:
        from hydroutils.hydro_stat import stat_error_i
    except Exception as error:  # pragma: no cover - 环境未就绪由 JS 先拦
        raise HydroError('ENV_NOT_READY', '导入 hydroutils 失败：%s' % error)

    obs = np.asarray(observed, dtype=float)
    sim = np.asarray(simulated, dtype=float)
    mask = np.isfinite(obs) & np.isfinite(sim)
    if int(mask.sum()) < 2:
        return {name: None for name in names}
    try:
        full = stat_error_i(obs[mask], sim[mask])
    except Exception as error:  # noqa: BLE001 - 数据条件导致的上游异常
        raise HydroError('DATA_PARSING_FAILED', '计算指标失败：%s' % error)
    out = {}
    for name in names:
        value = full.get(name) if isinstance(full, dict) else None
        try:
            number = float(value)
        except (TypeError, ValueError):
            number = None
        out[name] = number if number is not None and math.isfinite(number) else None
    return out


def _model_param_config(model, param_range_file):
    from hydromodel.models.model_config import resolve_model_param_config

    try:
        resolved = resolve_model_param_config(
            model, param_range_file=param_range_file, strict=bool(param_range_file)
        )
    except Exception as error:  # noqa: BLE001 - 上游对坏文件抛多种异常
        raise HydroError(
            'INVALID_INPUT',
            '参数范围文件不可用：%s' % error,
            {'hint': 'paramRangeFile 要指向一份包含该模型全部参数上下限的 YAML/JSON。'},
        )
    # 上游 ``get_model_param_config(model, kwargs)`` 认的是 ``kwargs['param_config']``，
    # 且要求它按模型名分键（见 model_config.py 的实现），所以这里再包一层。
    inner = resolved.get('model_param_config') if isinstance(resolved, dict) else None
    if not isinstance(inner, dict):
        inner = resolved
    return {model: inner}


def _parameter_names(model, param_config):
    # 两种形状都接：``{model: {param_range}}``（本脚本 _model_param_config 的返回）
    # 与 ``{param_range}``（上游 get_model_param_config 的返回）。
    if isinstance(param_config, dict) and model in param_config:
        param_config = param_config[model]
    try:
        return list(param_config['param_range'].keys())
    except Exception:  # noqa: BLE001 - 上游结构变动
        raise HydroError('UPSTREAM_ERROR', '读不到模型 %s 的参数名列表。' % model, {'retryable': False})


def _denormalize(model, normalized, param_config):
    from hydromodel.models.model_config import denormalize_parameter_dict

    vector = [float(item) for item in normalized]
    names = _parameter_names(model, param_config)
    if len(vector) != len(names):
        raise HydroError(
            'UPSTREAM_ERROR',
            '参数向量长度 %d 与参数名个数 %d 不一致。' % (len(vector), len(names)),
            {'retryable': False},
        )
    mapping = dict(zip(names, vector))
    try:
        physical = denormalize_parameter_dict(mapping, param_config)
    except Exception as error:  # noqa: BLE001
        raise HydroError('UPSTREAM_ERROR', '参数反归一化失败：%s' % error, {'retryable': False})
    return {name: float(physical[name]) for name in names}


def _simulate_model(model, inputs, physical, warmup, time_step_hours):
    """调上游模型函数，返回与 ``inputs['flow']`` 等长的模拟序列。"""
    import numpy as np

    from hydromodel.models.model_dict import MODEL_DICT
    from hydromodel.models.model_config import inject_model_param_config

    function = MODEL_DICT.get(model)
    if function is None:
        raise HydroError('INVALID_INPUT', '模型 %s 不在上游注册表里。' % model)
    p_and_e = np.stack([inputs['prcp'], inputs['pet']], axis=1)[:, None, :]
    params_config = _model_param_config(model, None)
    ordered = _parameter_names(model, params_config[model])
    missing = [name for name in ordered if name not in physical]
    if missing:
        raise HydroError(
            'INVALID_INPUT',
            '缺少参数 %s。' % '、'.join(missing),
            {'expected': ordered,
             'hint': '用 hydro_model describe 看这个模型的参数清单。'},
        )
    vector = np.array([[float(physical[name]) for name in ordered]], dtype=float)
    kwargs = {
        'name': model,
        'param_config': params_config,
        'warmup_length': int(warmup),
        'normalized_params': False,
        'time_interval_hours': float(time_step_hours),
    }
    keyword = _PARAMS_KEYWORD.get(model, 'parameters')
    try:
        result = function(p_and_e, **{keyword: vector}, **kwargs)
    except TypeError:
        # 少数模型不接受 param_config/time_interval_hours（签名更老）。
        for key in ('param_config', 'time_interval_hours'):
            kwargs.pop(key, None)
        result = function(p_and_e, **{keyword: vector}, **kwargs)
    except Exception as error:  # noqa: BLE001 - 上游模型内部异常
        raise HydroError(
            'UPSTREAM_ERROR',
            '模型 %s 运行失败：%s' % (model, error),
            {'retryable': False,
             'hint': '先用 hydro_model describe 核对参数范围；dhf 还需要 mainRiverLength。'},
        )
    simulated = result[0] if isinstance(result, tuple) else result
    simulated = np.asarray(simulated, dtype=float)
    if simulated.ndim > 1:
        simulated = simulated.reshape(-1)
    # 上游模型只返回"预热之后"的结果（``p_and_e.shape[0] - warmup_length``），
    # 前面补 NaN 让它与完整时间轴对齐——否则所有下标都会偏 warmup 天。
    if len(simulated) == len(inputs['flow']) - int(warmup):
        padding = np.full(int(warmup), np.nan, dtype=float)
        simulated = np.concatenate([padding, simulated])
    if len(simulated) != len(inputs['flow']):
        raise HydroError(
            'UPSTREAM_ERROR',
            '模型输出长度 %d 与输入 %d 不一致。' % (len(simulated), len(inputs['flow'])),
            {'retryable': False},
        )
    return simulated


def _parameter_order(model, name):
    from hydromodel.models.model_config import MODEL_PARAM_DICT

    names = list(MODEL_PARAM_DICT[model]['param_range'].keys())
    return names.index(name) if name in names else 0


def _inject_param_config():
    """让上游模型拿到参数元数据，避免每条 RuntimeWarning 回落默认值。"""
    try:
        import hydromodel.models as models_module

        return getattr(models_module, 'inject_model_param_config', None) is not None
    except Exception:  # pragma: no cover
        return False

def _date_offset(start_text, days):
    """把 ``YYYY-MM-DD`` 往前推 ``days`` 天（纯标准库，不依赖 numpy）。"""
    import datetime

    try:
        base = datetime.date.fromisoformat(str(start_text)[:10])
    except ValueError:
        raise HydroError('INVALID_INPUT', '日期格式应为 YYYY-MM-DD，收到 %r。' % (start_text,))
    return (base - datetime.timedelta(days=int(days))).isoformat()


def _index_of(times, date_text):
    """第一条 >= ``date_text`` 的位置；找不到返回 ``len(times)``。"""
    prefix = str(date_text)[:10]
    for index, value in enumerate(times):
        if str(value)[:10] >= prefix:
            return index
    return len(times)


def _window(inputs, start, end):
    """按日期切片（含两端）。"""
    begin = _index_of(inputs['times'], start)
    finish = _index_of(inputs['times'], end)
    if finish < len(inputs['times']) and str(inputs['times'][finish])[:10] == str(end)[:10]:
        finish += 1
    return begin, max(begin, finish)


def _to_volume_rate(depth_mm, area_km2, step_hours):
    """mm/步长 → m³/s。"""
    if not area_km2:
        raise HydroError(
            'INVALID_INPUT',
            '要输出 m^3/s 需要流域面积（basinArea 参数或 attributes.csv 的 area 列）。',
        )
    seconds = float(step_hours) * 3600.0
    return [None if value is None else float(value) * area_km2 * 1e6 / 1000.0 / seconds
            for value in depth_mm]


def _staging_dir(params):
    directory = params.get('artifactDir')
    if not directory:
        raise HydroError('INTERNAL', '缺少 artifactDir。')
    os.makedirs(directory, exist_ok=True)
    return directory


def _write_series(path, times, observed, simulated, qsim_unit):
    """两列 CSV：``time,simulated``；同时把观测写成第二列（便于下游 diagnose）。"""
    lines = ['time,simulated,observed']
    for index, stamp in enumerate(times):
        sim = simulated[index] if index < len(simulated) else None
        obs = observed[index] if index < len(observed) else None
        lines.append('%s,%s,%s' % (
            str(stamp)[:19].replace('T', ' '),
            '' if sim is None else repr(float(sim)),
            '' if obs is None else repr(float(obs)),
        ))
    partial = path + '.partial'
    with open(partial, 'w', encoding='utf-8') as handle:
        handle.write('\n'.join(lines) + '\n')
    os.replace(partial, path)
    return {'path': path, 'rows': len(times), 'unit': qsim_unit}


# ----------------------------------------------------------------------
# calibrate
# ----------------------------------------------------------------------


class _StaticLoader(object):
    """替换上游 ``UnifiedDataLoader``：把插件读好的数组直接交出去。"""

    payload = None

    def __init__(self, data_config=None, *args, **kwargs):
        payload = type(self).payload or {}
        self.basin_ids = list(payload.get('basinIds') or [])
        self.basin_data_separate = None
        self._payload = payload
        self.data_config = data_config

    def load_data(self):
        return self._payload['pAndE'], self._payload['qobs']

    def get_basin_configs(self):
        area = self._payload.get('basinArea')
        return {basin: {'basin_area': area} for basin in self.basin_ids}


def _calibration_config(params, inputs, warmup_steps, output_dir, experiment):
    model = _require(params, 'model')
    algorithm = str(params.get('algorithm') or 'SCE_UA')
    algorithm_params = dict(params.get('algorithmParams') or {})
    config = {
        'data_cfgs': {
            'basin_ids': [inputs['basin']],
            'warmup_length': int(warmup_steps),
            'train_period': [str(params['trainPeriod'][0]), str(params['trainPeriod'][1])],
        },
        'model_cfgs': {'name': model},
        'training_cfgs': {
            'algorithm': algorithm,
            'loss': str(params.get('loss') or DEFAULT_LOSS),
            'output_dir': output_dir,
            'experiment_name': experiment,
            'save_config': True,
        },
    }
    key = {'SCE_UA': 'SCE_UA', 'GA': 'GA', 'scipy': 'scipy'}.get(algorithm, algorithm)
    config['training_cfgs'][key] = algorithm_params
    return config


def _unwrap_model(value):
    """上游把参数包成 ``{model: {...}}``；这里剥掉那层，只留参数字典。"""
    if isinstance(value, dict) and len(value) == 1:
        inner = list(value.values())[0]
        if isinstance(inner, dict) and not any(
            key in inner for key in ('best_params', 'objective_value')
        ):
            return {str(key): inner[key] for key in inner}
    return value or {}


def _drop_sampler_databases(directory):
    """删掉 spotpy 的采样数据库（xaj 一次率定能到几十 MB，属中间品）。"""
    removed = []
    for name in os.listdir(directory):
        lowered = name.lower()
        if lowered.endswith('.csv') and any(
            marker in lowered for marker in ('_sceua', '_ga', '_scipy', '_sceua_')
        ):
            try:
                os.remove(os.path.join(directory, name))
                removed.append(name)
            except OSError:
                pass
    return removed


def _read_calibration_results(output_dir, experiment):
    path = os.path.join(output_dir, experiment, 'calibration_results.json')
    if not os.path.exists(path):
        candidates = []
        for root, _dirs, files in os.walk(output_dir):
            if 'calibration_results.json' in files:
                candidates.append(os.path.join(root, 'calibration_results.json'))
        if not candidates:
            raise HydroError(
                'UPSTREAM_ERROR',
                '率定结束但没有找到 calibration_results.json。',
                {'outputDir': output_dir, 'retryable': False},
            )
        path = candidates[0]
    with open(path, 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    return path, payload


def _assert_model(model):
    if model not in CALIBRATABLE_MODELS:
        raise HydroError(
            'INVALID_INPUT',
            '不能率定模型 %r（可选：%s）。' % (model, ' / '.join(CALIBRATABLE_MODELS)),
            {'hint': '用 hydro_model {action:"list"} 看全部模型与它们不可率定的原因。'},
        )
    return model


def op_calibrate(params):
    model = _assert_model(_require(params, 'model'))
    train_period = _period(params, 'trainPeriod')
    test_period = _period(params, 'testPeriod')
    warmup_requested = int(params.get('warmupLength') or DEFAULT_WARMUP)

    extended_start = _date_offset(train_period[0], warmup_requested)
    load_period = [extended_start, train_period[1]]
    params = dict(params)
    params['period'] = load_period
    inputs = load_inputs(params)
    warnings = list(inputs['warnings'])

    warmup_steps = _index_of(inputs['times'], train_period[0])
    train_begin, train_end = _window(inputs, train_period[0], train_period[1])
    if train_end - train_begin < MIN_TRAIN_DAYS:
        raise HydroError(
            'INVALID_INPUT',
            '训练期只有 %d 天，至少要 %d 天。' % (train_end - train_begin, MIN_TRAIN_DAYS),
            {'hint': '把 trainPeriod 放宽，或检查数据集的时间范围。'},
        )
    if warmup_steps < MIN_WARMUP_DAYS:
        raise HydroError(
            'INVALID_INPUT',
            '训练期之前只有 %d 天可用于预热（至少要 %d 天）。' % (warmup_steps, MIN_WARMUP_DAYS),
            {'hint': '把 trainPeriod 起点往后挪，让数据在训练期之前还有足够历史。'},
        )
    effective_warmup = min(warmup_requested, warmup_steps)
    shortened = effective_warmup < warmup_requested
    if shortened:
        warnings.append('预热期从 %d 天缩短到 %d 天（数据起点限制）。' % (warmup_requested, effective_warmup))

    flow = inputs['flow'][warmup_steps:train_end]
    finite = _finite(flow)
    if finite.size and float(np.nanstd(finite)) == 0.0:
        raise HydroError(
            'INVALID_INPUT',
            '训练期观测流量是常数，率定无意义。',
            {'hint': '换一个时段或流域；也可以先用 hydro_qc check 看数据。'},
        )

    output_dir = _staging_dir(params)
    experiment = 'run'
    _StaticLoader.payload = {
        'basinIds': [inputs['basin']],
        'basinArea': _basin_area_from(params, inputs),
        'pAndE': np.stack([inputs['prcp'], inputs['pet']], axis=1)[:, None, :],
        'qobs': inputs['flow'][:, None, None],
    }
    import hydromodel.trainers.unified_calibrate as calibrate_module

    original_loader = calibrate_module.UnifiedDataLoader
    calibrate_module.UnifiedDataLoader = _StaticLoader
    try:
        from hydromodel import calibrate as upstream_calibrate

        config = _calibration_config(params, inputs, effective_warmup, output_dir, experiment)
        upstream_calibrate(config)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游率定异常类型不可控
        raise HydroError(
            'UPSTREAM_ERROR',
            '率定失败：%s' % error,
            {'retryable': False,
             'hint': '先跑 hydro_model check 确认依赖齐全；SCE-UA 需要 (2×参数数+1)×ngs ≤ rep。'},
        )
    finally:
        calibrate_module.UnifiedDataLoader = original_loader
        _StaticLoader.payload = None

    results_path, payload = _read_calibration_results(output_dir, experiment)
    # 上游把结果**直接按流域名平铺**在顶层（实测 0.4.0：{"01052500": {...}}），
    # 不套 "results" 键；两种形状都接住。
    results = payload.get('results') if isinstance(payload, dict) else None
    if not isinstance(results, dict):
        results = {key: value for key, value in payload.items()
                   if isinstance(value, dict) and 'best_params' in value}
    if not results:
        raise HydroError(
            'UPSTREAM_ERROR',
            '率定结果文件里没有 results。',
            {'retryable': False, 'file': results_path},
        )
    entry = results.get(inputs['basin']) or list(results.values())[0]
    normalized = _unwrap_model(entry.get('best_params_normalized') or entry.get('best_params'))
    physical = _unwrap_model(entry.get('best_params_denormalized') or normalized)
    raw_params = _unwrap_model(entry.get('best_params'))
    objective = entry.get('objective_value')

    param_config = _model_param_config(model, params.get('paramRangeFile'))
    simulated = _simulate_model(
        model,
        inputs,
        {str(key): float(value) for key, value in physical.items()},
        effective_warmup,
        inputs['stepHours'],
    )
    observed_train = inputs['flow'][warmup_steps:train_end]
    simulated_train = simulated[warmup_steps:train_end]
    metric_names = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']
    metrics = _metrics(observed_train, simulated_train, metric_names)

    series = _write_series(
        os.path.join(output_dir, 'simulated_series.csv'),
        inputs['times'][warmup_steps:train_end],
        observed_train,
        simulated_train,
        'mm/step',
    )

    sampler_removed = _drop_sampler_databases(os.path.join(output_dir, experiment))
    if sampler_removed:
        warnings.append('已删除 %d 个采样中间库（%s）。' % (len(sampler_removed), '、'.join(sampler_removed[:3])))

    try:
        objective_value = float(objective) if objective is not None else None
    except (TypeError, ValueError):
        objective_value = None
    diverged = objective_value is None or not math.isfinite(objective_value)

    return {
        'data': {
            'op': 'calibrate',
            'model': model,
            'algorithm': str(params.get('algorithm') or 'SCE_UA'),
            'basinId': inputs['basin'],
            'bestParams': physical,
            'bestParamsNormalized': normalized,
            'bestParamsRaw': raw_params,
            'objectiveValue': objective_value,
            'diverged': bool(diverged),
            'metrics': metrics,
            'warmupWindow': {
                'requested': warmup_requested,
                'effective': effective_warmup,
                'shortened': bool(shortened),
            },
            'evalWindow': {'start': train_period[0], 'end': train_period[1]},
            'testPeriod': test_period,
            'nValid': int(np.isfinite(observed_train).sum()),
            'timeUnit': inputs['timeUnit'],
            'stepHours': inputs['stepHours'],
            'parameterNames': _parameter_names(model, param_config),
            'files': [series, {'path': results_path, 'kind': 'calibrationResults'}],
        },
        'warnings': warnings,
    }


def _basin_area_from(params, inputs):
    area = params.get('basinArea')
    if area is not None:
        return float(area)
    return None


# ----------------------------------------------------------------------
# simulate / evaluate
# ----------------------------------------------------------------------


def _load_for_period(params, period):
    scoped = dict(params)
    scoped['period'] = period
    return load_inputs(scoped)


def _physical_params(params, inputs):
    explicit = params.get('parameters')
    if isinstance(explicit, dict) and explicit:
        return {str(key): float(value) for key, value in explicit.items()}
    calibration = params.get('fromCalibration')
    if not calibration or not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            'parameters 与 fromCalibration 必须给一个。',
            {'hint': 'fromCalibration 要指向 hydro_calibrate 产出的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    best = payload.get('bestParams') or payload.get('best_params_denormalized') or {}
    if not best and isinstance(payload, dict):
        # 上游 calibration_results.json 按流域平铺：{"01052500": {best_params_denormalized: {model: {...}}}}
        for value in payload.values():
            if isinstance(value, dict) and ('best_params_denormalized' in value or 'best_params' in value):
                best = _unwrap_model(value.get('best_params_denormalized') or value.get('best_params'))
                break
    best = _unwrap_model(best)
    if not best:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '率定结果里没有物理参数（bestParams）。',
            {'file': str(calibration)},
        )
    return {str(key): float(value) for key, value in best.items()}


def op_simulate(params):
    model = _assert_model(_require(params, 'model'))
    # period 可省略：用率定结果的测试期兜底（evaluate 的默认行为）。
    if params.get('period'):
        period = _period(params, 'period')
    else:
        period = _period_from_calibration(params, 'period')
    warmup_requested = int(params.get('warmupLength') or DEFAULT_WARMUP)
    import numpy as np

    scoped = dict(params)
    scoped['period'] = [_date_offset(period[0], warmup_requested), period[1]]
    inputs = load_inputs(scoped)
    warnings = list(inputs['warnings'])
    warmup_steps = _index_of(inputs['times'], period[0])
    if warmup_steps < 1:
        warnings.append('时段起点之前没有数据，模型按 0 天预热运行（结果可能偏差）。')
    physical = _physical_params(params, inputs)
    simulated = _simulate_model(model, inputs, physical, warmup_steps, inputs['stepHours'])
    begin, end = _window(inputs, period[0], period[1])
    times = inputs['times'][begin:end]
    simulated_window = simulated[begin:end]
    observed_window = inputs['flow'][begin:end]
    unit = str(params.get('unit') or 'mm/d')
    area = params.get('basinArea')
    if unit in ('m^3/s', 'm3/s'):
        values = _to_volume_rate(simulated_window, area, inputs['stepHours'])
        observed_values = [None if not math.isfinite(float(item)) else
                           float(item) * float(area) * 1e6 / 1000.0 / (inputs['stepHours'] * 3600.0)
                           for item in observed_window] if area else [None] * len(times)
    else:
        values = [None if not math.isfinite(float(item)) else float(item) for item in simulated_window]
        observed_values = [None if not math.isfinite(float(item)) else float(item) for item in observed_window]

    staging = _staging_dir(params)
    series = _write_series(os.path.join(staging, 'simulated_series.csv'), times,
                           observed_values, values, unit)
    metric_names = params.get('metrics') or ['NSE', 'KGE', 'RMSE']
    metrics = _metrics(observed_values, values, [str(item) for item in metric_names])
    echo = None
    if len(values) <= 200:
        echo = [{'time': str(times[index])[:10], 'simulated': values[index]}
                for index in range(len(values))]
    elif len(values) > 200:
        warnings.append('序列 %d 点超过 200 的内联回显上限，逐点值请读产物 CSV。' % len(values))

    return {
        'data': {
            'op': 'simulate',
            'model': model,
            'basinId': inputs['basin'],
            'period': {'start': period[0], 'end': period[1]},
            'unit': unit,
            'rows': len(values),
            'warmupSteps': warmup_steps,
            'parameters': physical,
            'metrics': metrics,
            'qsim': echo,
            'files': [series],
        },
        'warnings': warnings,
    }


def _period_from_calibration(params, key):
    """从率定产物里恢复时段——省得用户为了评估再去查一遍测试期。"""
    calibration = params.get('fromCalibration')
    if not calibration or not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            '缺少参数 %s，且没有可用的率定结果可恢复（fromCalibration 不存在）。' % key,
            {'hint': '给出 period（["起","止"]），或把 fromCalibration 指向 hydro_calibrate 的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    test = payload.get('testPeriod') or payload.get('test_period')
    if not test:
        raise HydroError(
            'INVALID_INPUT',
            '率定结果里没有测试期，请用 period 参数给出时段。',
        )
    return [str(test[0]), str(test[1])]


def op_evaluate(params):
    calibration = _require(params, 'fromCalibration')
    if not os.path.exists(str(calibration)):
        raise HydroError(
            'INVALID_INPUT',
            '找不到率定结果文件：%s' % calibration,
            {'hint': 'fromCalibration 要指向 hydro_calibrate 产物里的 calibration.json。'},
        )
    with open(str(calibration), 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    model = str(params.get('model') or payload.get('model') or '')
    if not model:
        raise HydroError('INVALID_INPUT', '率定结果里没有模型名，请用 model 参数指定。')
    period = params.get('period')
    if not period:
        test = payload.get('testPeriod') or payload.get('test_period')
        if not test:
            raise HydroError(
                'INVALID_INPUT',
                '率定结果里没有测试期，请用 period 参数给出评估时段。',
            )
        period = [str(test[0]), str(test[1])]
    period = _period({'period': period}, 'period')

    metrics_requested = [str(item) for item in (params.get('metrics') or ['NSE', 'KGE', 'RMSE'])]
    scoped = dict(params)
    scoped['model'] = model
    scoped['period'] = period
    scoped['fromCalibration'] = calibration
    scoped['metrics'] = metrics_requested
    result = op_simulate(scoped)
    data = result['data']
    data['op'] = 'evaluate'
    data['calibration'] = str(calibration)
    data['requestedMetrics'] = metrics_requested
    return {'data': data, 'warnings': result.get('warnings') or []}


# ----------------------------------------------------------------------
# 入口
# ----------------------------------------------------------------------


def _read_request(argv):
    if not argv or len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 model_run.py <request.json>。')
    path = argv[1]
    if not os.path.exists(path):
        raise HydroError('INVALID_INPUT', '找不到请求文件：%s' % path)
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            payload = json.load(handle)
    except ValueError as error:
        raise HydroError('INVALID_INPUT', '无法读取请求文件 %s：%s' % (path, error))
    if not isinstance(payload, dict):
        raise HydroError('INVALID_INPUT', '请求文件必须是对象。')
    params = payload.get('params')
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', 'params 必须是对象。')
    merged = dict(params)
    if 'artifactDir' not in merged and payload.get('artifactDir'):
        merged['artifactDir'] = payload['artifactDir']
    return merged


def _execute(params):
    operation = str(params.get('op') or '')
    if operation == 'calibrate':
        return op_calibrate(params)
    if operation == 'simulate':
        return op_simulate(params)
    if operation == 'evaluate':
        return op_evaluate(params)
    raise HydroError(
        'INVALID_INPUT',
        '未知 op：%r（只支持 %s）。' % (operation, ' / '.join(OPS)),
    )


def main(argv=None):
    argv = list(sys.argv if argv is None else argv)
    original = sys.stdout
    sys.stdout = sys.stderr
    try:
        try:
            params = _read_request(argv)
            result = _execute(params)
        finally:
            sys.stdout = original
        _emit(result.get('data'), result.get('warnings'))
        return 0
    except HydroError as error:
        sys.stdout = original
        _diag('失败（%s）：%s' % (error.code, error.message))
        _emit_failure(error)
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让栈打到 stdout
        sys.stdout = original
        import traceback

        traceback.print_exc(file=sys.stderr)
        wrapped = HydroError('INTERNAL', '未预期的错误：%s' % error, {'retryable': False})
        _emit_failure(wrapped)
        return 1


if __name__ == '__main__':
    sys.exit(main())
