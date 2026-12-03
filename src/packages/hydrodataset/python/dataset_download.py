#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydrodataset / download —— 下载公开数据集（specs/11 §2.2 action=download）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：以 ``argv[1]`` 接收一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "dataset_download",
     "params": {"dataset": "caravan", "targetPath": "/abs/dataset/caravan"},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**::

    成功 {"ok": true, "schemaVersion": 1,
          "data": {"dataset": "caravan", "path": "/abs/dataset/caravan",
                   "bytes": 412345678, "files": 132, "basinCount": 6831,
                   "timeRange": ["1981-01-01", "2020-12-31"],
                   "license": null},
          "artifacts": [], "warnings": []}
    失败 {"ok": false, "error": {"code": "UPSTREAM_ERROR", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。
诊断：进度、警告一律写 **stderr**；stdout 必须保持干净。

为什么只有 caravan
=================
上游 27 个别名里只有 ``Caravan.__init__`` 自带下载（``caravan.py:50-60``：
``is_data_ready()`` 抛 ``FileNotFoundError`` → ``download_data_source()``）。
其余数据集要么要求用户自己去 aqua-fetch / 官网下载，要么体积数 GB 且受许可约束
（CAMELS-US 10–20 GB、HYSETS 30 GB+），不适合由插件代下。

**体积大、要联网：调用方必须已经拿到用户确认**（JS 侧 logic 层的
``confirm:true`` 门禁），本脚本只负责执行下载与统计。

语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``；
``hydrodataset`` 只在真正下载时惰性 import（本文件因此能在无该包的机器上做语法/参数测试）。
"""

import json
import os
import sys

ENVELOPE_SCHEMA_VERSION = 1

# 首版支持自动下载的数据集（与 JS 侧 dataset.logic.js 的 AUTO_DOWNLOAD_READERS 一致）。
AUTO_DOWNLOAD_DATASETS = ('caravan',)

_INPUT_ERROR_CODES = ('INVALID_INPUT',)


class HydroError(Exception):
    """脚本内部的分类错误；``main`` 会把它转成失败信封与对应退出码。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        super(HydroError, self).__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = bool(retryable)
        if exit_code is None:
            exit_code = 2 if code in _INPUT_ERROR_CODES else 1
        self.exit_code = int(exit_code)


# ----------------------------------------------------------------------
# 信封输出
# ----------------------------------------------------------------------


def _emit(payload):
    """把应答信封写到 stdout：单行 JSON、UTF-8、保留中文、禁止 NaN。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + '\n')
    sys.stdout.flush()


def _emit_failure(code, message, details=None, retryable=False):
    """输出失败信封。"""
    _emit({'ok': False, 'error': {
        'code': code,
        'message': message,
        'retryable': bool(retryable),
        'details': details or {},
    }})


def _diag(text):
    """诊断信息只走 stderr；写失败不影响主流程。"""
    try:
        sys.stderr.write(str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - 诊断写失败必须静默
        pass


# ----------------------------------------------------------------------
# 主流程
# ----------------------------------------------------------------------


def main(argv=None):
    """执行一次下载请求，返回退出码。"""
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让 traceback 污染 stdout
        _emit_failure('INTERNAL', '下载执行失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': payload['data'],
        'artifacts': [],
        'warnings': payload.get('warnings', []),
    })
    _diag('完成：bytes=%d files=%d' % (payload['data']['bytes'], payload['data']['files']))
    return 0


def _execute(argv):
    """读请求、跑下载、统计体积，返回 ``{'data': …, 'warnings': […]}``。"""
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 dataset_download.py <request.json>。')

    request_path = argv[1]
    try:
        with open(request_path, 'r', encoding='utf-8') as handle:
            request = json.load(handle)
    except (OSError, ValueError) as error:
        raise HydroError(
            'INVALID_INPUT',
            '无法读取请求文件 %s：%s。' % (request_path, error),
            {'path': request_path},
        )
    if not isinstance(request, dict):
        raise HydroError('INVALID_INPUT', '请求体必须是 JSON 对象。')

    params = request.get('params')
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', '请求体缺少 params 对象。')

    dataset = params.get('dataset')
    if not isinstance(dataset, str) or dataset.strip() == '':
        raise HydroError('INVALID_INPUT', '缺少必需参数 dataset。', {'field': 'dataset'})
    dataset = dataset.strip()
    if dataset not in AUTO_DOWNLOAD_DATASETS:
        raise HydroError(
            'INVALID_INPUT',
            '数据集 %s 不支持自动下载（首版只支持 %s）。' % (dataset, '、'.join(AUTO_DOWNLOAD_DATASETS)),
            {'dataset': dataset,
             'hint': '其余数据集请用 aqua-fetch 或官网下载，再用 hydro_dataset register_local 登记目录。'},
        )

    target = params.get('targetPath')
    if not isinstance(target, str) or target.strip() == '':
        raise HydroError('INVALID_INPUT', '缺少必需参数 targetPath（目标目录绝对路径）。',
                         {'field': 'targetPath'})
    target = target.strip()
    if not os.path.isabs(target):
        raise HydroError('INVALID_INPUT', 'targetPath 必须是绝对路径：%r。' % target,
                         {'path': target})

    try:
        os.makedirs(target, exist_ok=True)
    except OSError as error:
        raise HydroError(
            'INTERNAL',
            '无法创建目标目录 %s：%s。' % (target, error),
            {'path': target, 'hint': '检查磁盘权限与剩余空间。'},
        )

    _diag('开始下载 %s → %s' % (dataset, target))
    reader = _construct_reader(dataset, target)

    warnings = []
    basin_count = None
    time_range = None
    license_name = None

    try:
        ids = reader.read_object_ids()
        basin_count = int(len(ids))
    except Exception as error:  # noqa: BLE001 - 统计失败不影响下载结果
        warnings.append('无法统计流域数（%s）；下载本身已完成。' % error)

    default_range = getattr(reader, 'default_t_range', None)
    if isinstance(default_range, (list, tuple)) and len(default_range) == 2:
        time_range = [str(default_range[0]), str(default_range[1])]
    else:
        warnings.append('该 reader 未声明 default_t_range，时间范围未知。')

    license_name = getattr(reader, 'license', None)
    if not isinstance(license_name, str) or license_name == '':
        license_name = None
        warnings.append('上游未声明 license；使用前请自行核对该数据集的许可条款。')

    total_bytes, file_count = _measure(target)
    return {
        'data': {
            'dataset': dataset,
            'path': target,
            'bytes': total_bytes,
            'files': file_count,
            'basinCount': basin_count,
            'timeRange': time_range,
            'license': license_name,
        },
        'warnings': warnings,
    }


def _construct_reader(dataset, target):
    """惰性 import 并构造上游 reader（缺包 → ENV_NOT_READY）。"""
    try:
        from hydrodataset.caravan import Caravan  # noqa: PLC0415 - 惰性导入，见文件头
    except ImportError as error:
        raise HydroError(
            'ENV_NOT_READY',
            '当前 Python 环境缺少 hydrodataset，无法下载：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
        )

    try:
        # Caravan.__init__ 在数据缺失时自动下载（caravan.py:50-60）。
        return Caravan(target)
    except Exception as error:  # noqa: BLE001 - 网络/解压失败统一归 UPSTREAM_ERROR
        raise HydroError(
            'UPSTREAM_ERROR',
            '下载 %s 失败：%s。' % (dataset, error),
            {'path': target, 'retryable': True,
             'hint': '多为网络中断或磁盘空间不足；可稍后重试，已下载的部分会被复用。'},
            retryable=True,
        )


def _measure(root):
    """统计目录下的文件数与总字节数（跟随真实目录，不跟随符号链接）。"""
    total = 0
    count = 0
    for base, _dirs, files in os.walk(root, followlinks=False):
        for name in files:
            path = os.path.join(base, name)
            count += 1
            try:
                total += os.path.getsize(path)
            except OSError:
                continue
    return total, count


if __name__ == '__main__':
    raise SystemExit(main())