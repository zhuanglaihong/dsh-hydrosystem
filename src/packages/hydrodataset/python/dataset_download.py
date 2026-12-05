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
import shutil
import sys
import urllib.request

ENVELOPE_SCHEMA_VERSION = 1

# 首版支持自动下载的数据集（与 JS 侧 dataset.logic.js 的 AUTO_DOWNLOAD_READERS 一致）。
AUTO_DOWNLOAD_DATASETS = ('caravan',)

# 下载清单：URL 与体积必须来自上游真身，不能凭印象。
# `hydrodataset/caravan.py` 把 URL 固化成 record/7944025 的 Caravan.zip（0.3 版），
# Zenodo 实测 content-length = 12515557400 字节 ≈ 11.7 GiB（2026-12-03，
# `curl -r 0-99` 返回 206 + content-length 11.7 GiB 确认支持 Range）。
# `parentLevels`: 上游 `download_dir = data_source_dir.parent.parent`，而 `_base_dir()`
# 直接返回 `data_source_dir`（= 我们传的 uri），所以 zip 落在 uri 的上两级目录。
DOWNLOAD_MANIFEST = {
    'caravan': {
        'url': 'https://zenodo.org/records/7944025/files/Caravan.zip',
        'bytes': 12515557400,
        'filename': 'Caravan.zip',
        'parentLevels': 2,
    },
}

# 断点续传前要求磁盘至少比剩余字节多这么多余量（解压还要一份空间）。
DISK_MARGIN_BYTES = 512 * 1024 * 1024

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
    """执行一次下载请求，返回退出码。"""
    _reconfigure_stdio()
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

    warnings = []
    download_info = None
    if params.get('resume') is True:
        download_info = _resumable_download(dataset, target)
        if download_info.get('skipped'):
            warnings.append('压缩包已完整（%.2f GB），跳过下载，直接解压。'
                            % (download_info['bytes'] / 1e9))
        elif download_info.get('resumedFrom', 0) > 0:
            warnings.append('从断点继续下载（已存在 %.2f GB）。'
                            % (download_info['resumedFrom'] / 1e9))

    _diag('开始下载 %s → %s' % (dataset, target))
    reader = _construct_reader(dataset, target)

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
            'download': None if download_info is None else {
                'zipPath': download_info['zipPath'],
                'bytes': download_info['bytes'],
                'resumedFrom': download_info['resumedFrom'],
                'skipped': download_info['skipped'],
            },
        },
        'warnings': warnings,
    }


def _zip_path_for(dataset, target):
    """算出上游解压器期望的压缩包路径。

    `hydrodataset/caravan.py` 的 `download_data_source()` 里
    `download_dir = data_source_dir.parent.parent`，而 `_base_dir()` 直接返回
    `data_source_dir`（即我们传的 uri）。所以 zip 要放在 target 往上两级。
    """
    manifest = DOWNLOAD_MANIFEST.get(dataset)
    if manifest is None:
        raise HydroError('INVALID_INPUT', '数据集 %s 没有下载清单。' % dataset, {'dataset': dataset})
    parent = target
    for _ in range(manifest['parentLevels']):
        parent = os.path.dirname(parent)
    return os.path.join(parent, manifest['filename'])


def _free_bytes(path):
    """返回 path 所在分区的剩余字节；取不到返回 None（不阻断，只是不提前拦）。"""
    probe = path
    while probe and not os.path.exists(probe):
        probe = os.path.dirname(probe)
    try:
        usage = shutil.disk_usage(probe or os.getcwd())
    except OSError:
        return None
    return int(usage.free)


def _resumable_download(dataset, target, opener=None, progress=None, chunk_size=1 << 20):
    """按 Range 断点续传下载数据集的压缩包。

    为什么不用上游：`hydroutils.hydro_file.download_zip_files` 会把整个 zip
    读进内存（`io.BytesIO(...)`），11.7 GiB 会 OOM；而且上游发现大小不符就
    `unlink()` 重下。这里流式写到 `<zip>.part`，中断后可接着下。

    返回 ``{'zipPath', 'bytes', 'resumedFrom', 'skipped'}``。
    """
    manifest = DOWNLOAD_MANIFEST.get(dataset)
    if manifest is None:
        raise HydroError('INVALID_INPUT', '数据集 %s 没有下载清单。' % dataset, {'dataset': dataset})
    url = manifest['url']
    expected = int(manifest['bytes'])
    zip_path = _zip_path_for(dataset, target)
    part_path = zip_path + '.part'
    zip_dir = os.path.dirname(zip_path)

    try:
        os.makedirs(zip_dir, exist_ok=True)
    except OSError as error:
        raise HydroError('INTERNAL', '无法创建下载目录 %s：%s。' % (zip_dir, error), {'path': zip_dir})

    # 已经下完：直接跳过（幂等，重复调用不会重下 11.7 GiB）。
    if os.path.isfile(zip_path):
        size = os.path.getsize(zip_path)
        if size == expected:
            return {'zipPath': zip_path, 'bytes': size, 'resumedFrom': 0, 'skipped': True}
        _diag('已存在的压缩包大小不符（%d ≠ %d），改用它续传。' % (size, expected))
        os.replace(zip_path, part_path)

    offset = os.path.getsize(part_path) if os.path.isfile(part_path) else 0
    if offset > expected:
        _diag('残留分片比目标还大（%d > %d），丢弃重下。' % (offset, expected))
        os.remove(part_path)
        offset = 0

    free = _free_bytes(zip_dir)
    remaining = expected - offset
    if free is not None and free < remaining + DISK_MARGIN_BYTES:
        raise HydroError(
            'INTERNAL',
            '磁盘空间不足：还需要 %.2f GB（含 %.1f GB 余量），当前只剩 %.2f GB。'
            % (remaining / 1e9, DISK_MARGIN_BYTES / 1e9, free / 1e9),
            {'needBytes': remaining + DISK_MARGIN_BYTES, 'freeBytes': free, 'path': zip_dir,
             'hint': '清理磁盘或改 datasetsDir 到更大的分区（hydro_workspace status 可看当前路径）。'},
        )

    fire = opener or urllib.request.urlopen
    request = urllib.request.Request(url)
    if offset > 0:
        request.add_header('Range', 'bytes=%d-' % offset)

    _diag('下载 %s → %s（从 %d 字节开始）' % (url, part_path, offset))
    mode = 'ab' if offset > 0 else 'wb'
    resume_from = offset
    reported = -1.0
    with fire(request) as response:
        status = getattr(response, 'status', None) or response.getcode()
        if offset > 0 and status != 206:
            # 服务器忽略了 Range：只能从头写，别把新内容追加到旧分片后面。
            _diag('服务器未按 Range 返回（状态 %s），从头下载。' % status)
            mode = 'wb'
            offset = 0
            resume_from = 0
        with open(part_path, mode) as handle:
            while True:
                chunk = response.read(chunk_size)
                if not chunk:
                    break
                handle.write(chunk)
                offset += len(chunk)
                percent = 100.0 * offset / expected if expected else 0.0
                if percent - reported >= 5.0:
                    reported = percent
                    text = '下载进度 %.0f%%（%d / %d 字节）' % (percent, offset, expected)
                    if progress is not None:
                        progress(offset, expected)
                    else:
                        _diag(text)

    size = os.path.getsize(part_path)
    if size != expected:
        raise HydroError(
            'UPSTREAM_ERROR',
            '下载不完整：得到 %d 字节，应为 %d 字节。已保留分片，重跑会接着下。'
            % (size, expected),
            {'bytes': size, 'expectedBytes': expected, 'partPath': part_path},
            retryable=True,
        )
    os.replace(part_path, zip_path)
    return {'zipPath': zip_path, 'bytes': size, 'resumedFrom': resume_from, 'skipped': False}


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