#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydrodataset / public_download —— 按平台公开 API 下载任意公开数据集。

信封协议（specs/01-envelope §3.2）
==================================
请求 ``argv[1]`` 指向的 JSON 文件::

    {"schemaVersion": 1,
     "operation": "public_download",
     "params": {"dataset": "camels_us",
                "source": {"kind": "zenodo", "ref": "15529996"},
                "targetPath": "/abs/dataset/camels_us",
                "resume": true},
     "artifactDir": "/abs/path"}

响应 stdout 一行 JSON，``data`` 形如::

    {"dataset": "camels_us", "path": "…", "bytes": 14565262987, "files": 5,
     "archives": 5, "extracted": true, "removedArchives": true,
     "downloadDir": "…/_download"}

诊断写 stderr；退出码 0 成功 / 2 参数错误 / 1 执行失败。

为什么不用上游下载器
===================
``hydrodataset`` 只给 5 个类实现了 ``download_data_source``（``camels.py:288`` 明写
「Now we only support CAMELS-US's downloading」）。这里按各平台的**公开 API** 解析
文件清单，因此对 24 个数据集都成立：

- ``zenodo``     ``/api/records/<id>`` → ``files[].links.self``
- ``figshare``   ``/v2/articles/<id>`` → ``files[].download_url``
- ``dataverse``  ``/api/datasets/:persistentId`` → ``dataFile.id`` → ``/api/access/datafile/<id>``
- ``hydroshare`` 整个资源打包 ``/hsapi/resource/<id>/zip/``
- ``osf``        ``https://osf.io/download/<file>/``
- ``direct``     单一 URL

体积大、要联网：调用方必须已经拿到用户确认（JS 侧 ``confirm:true`` 门禁）。

语法兼容 **Python 3.9**（系统解释器只用来跑纯逻辑测试）：不用 ``X | Y`` 注解、
不用 ``match``；只依赖标准库。
"""

import json
import os
import shutil
import tempfile
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

ENVELOPE_SCHEMA_VERSION = 1

USER_AGENT = 'dsh-hydrosystem/1.0 (public dataset download)'
CHUNK = 1024 * 1024
API_TIMEOUT_SECONDS = 60
ARCHIVE_SUFFIXES = ('.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2')


class DownloadError(Exception):
    """面向用户的可读失败（带 code）。"""

    def __init__(self, code, message, details=None):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.details = details or {}


def _log(message):
    sys.stderr.write('[public_download] %s\n' % message)
    sys.stderr.flush()


def _progress(phase, **fields):
    sys.stderr.write('HYDRO_DATA_DOWNLOAD ' + json.dumps(dict(phase=phase, **fields)) + '\n')
    sys.stderr.flush()


def _request(url, headers=None, method='GET'):
    merged = {'user-agent': USER_AGENT}
    if headers:
        merged.update(headers)
    request = urllib.request.Request(url, headers=merged, method=method)
    return urllib.request.urlopen(request, timeout=API_TIMEOUT_SECONDS)


def _get_json(url):
    with _request(url, {'accept': 'application/json'}) as response:
        raw = response.read()
    try:
        return json.loads(raw.decode('utf-8'))
    except ValueError as error:
        raise DownloadError(
            'UPSTREAM_ERROR',
            '解析 %s 的元数据失败：%s' % (url, error),
            {'url': url},
        )


# --------------------------------------------------------------------------- #
# 解析器：把 source 变成 [{url, name, size}]
# --------------------------------------------------------------------------- #


def _size_of(entry):
    for key in ('size', 'filesize', 'bytes'):
        value = entry.get(key)
        if isinstance(value, (int, float)) and value > 0:
            return int(value)
    return None


def resolve_zenodo(source):
    record = source.get('ref')
    if not record:
        raise DownloadError('INVALID_INPUT', 'zenodo 来源缺少 record id。')
    payload = _get_json('https://zenodo.org/api/records/%s' % record)
    files = payload.get('files') or []
    if not files:
        raise DownloadError(
            'UPSTREAM_ERROR',
            'Zenodo %s 已发布但文件清单为空（作者尚未上传）。' % record,
            {'home': 'https://zenodo.org/records/%s' % record},
        )
    resolved = []
    for item in files:
        links = item.get('links') or {}
        url = links.get('self') or links.get('content')
        if not url:
            continue
        resolved.append({
            'url': url,
            'name': item.get('key') or os.path.basename(urllib.parse.urlparse(url).path),
            'size': _size_of(item),
        })
    if not resolved:
        raise DownloadError('UPSTREAM_ERROR', 'Zenodo %s 的文件没有可下载链接。' % record)
    return resolved


def resolve_figshare(source):
    article = source.get('ref')
    if not article:
        raise DownloadError('INVALID_INPUT', 'figshare 来源缺少 article id。')
    payload = _get_json('https://api.figshare.com/v2/articles/%s' % article)
    files = payload.get('files') or []
    if not files:
        raise DownloadError('UPSTREAM_ERROR', 'figshare %s 里没有文件。' % article)
    return [{
        'url': item.get('download_url'),
        'name': item.get('name') or 'file-%s' % item.get('id'),
        'size': _size_of(item),
    } for item in files if item.get('download_url')]


def resolve_dataverse(source):
    host = source.get('host')
    persistent_id = source.get('ref')
    if not host or not persistent_id:
        raise DownloadError('INVALID_INPUT', 'dataverse 来源缺少 host 或 persistentId。')
    query = urllib.parse.urlencode({'persistentId': persistent_id})
    payload = _get_json('https://%s/api/datasets/:persistentId?%s' % (host, query))
    version = ((payload.get('data') or {}).get('latestVersion') or {})
    entries = version.get('files') or []
    resolved = []
    for entry in entries:
        data_file = entry.get('dataFile') or {}
        file_id = data_file.get('id')
        if file_id is None:
            continue
        resolved.append({
            'url': 'https://%s/api/access/datafile/%s' % (host, file_id),
            'name': data_file.get('filename') or str(file_id),
            'size': _size_of(data_file),
        })
    if not resolved:
        raise DownloadError('UPSTREAM_ERROR', '%s 的数据集里没有可下载文件。' % host)
    return resolved


def resolve_hydroshare(source):
    resource = source.get('ref')
    if not resource:
        raise DownloadError('INVALID_INPUT', 'hydroshare 来源缺少 resource id。')
    # 整个资源一个包：HydroShare 的逐文件 API 分页且要额外头，zip 端点最稳。
    return [{
        'url': 'https://www.hydroshare.org/hsapi/resource/%s/zip/' % resource,
        'name': '%s.zip' % resource,
        'size': None,
    }]


def resolve_osf(source):
    files = source.get('files') or []
    if not files:
        raise DownloadError('INVALID_INPUT', 'osf 来源缺少文件 id 列表。')
    return [{
        'url': 'https://osf.io/download/%s/' % file_id,
        'name': 'osf-%s' % file_id,
        'size': None,
    } for file_id in files]


def resolve_direct(source):
    url = source.get('url')
    if not url:
        raise DownloadError('INVALID_INPUT', 'direct 来源缺少 url。')
    return [{
        'url': url,
        'name': os.path.basename(urllib.parse.urlparse(url).path) or 'download.bin',
        'size': None,
    }]


RESOLVERS = {
    'zenodo': resolve_zenodo,
    'figshare': resolve_figshare,
    'dataverse': resolve_dataverse,
    'hydroshare': resolve_hydroshare,
    'osf': resolve_osf,
    'direct': resolve_direct,
}


def resolve_files(source):
    """按 kind 解析文件清单。未知 kind 直接报错（新增 kind 要两边一起加）。"""
    kind = source.get('kind')
    resolver = RESOLVERS.get(kind)
    if resolver is None:
        raise DownloadError(
            'INVALID_INPUT',
            '未知的下载来源类型 "%s"。' % kind,
            {'hint': '可用：%s' % ', '.join(sorted(RESOLVERS))},
        )
    return resolver(source)


# --------------------------------------------------------------------------- #
# 下载（支持 Range 断点续传）
# --------------------------------------------------------------------------- #


def _content_length(response):
    value = response.headers.get('content-length')
    try:
        return int(value) if value else None
    except (TypeError, ValueError):
        return None


def download_one(item, destination, resume=True):
    """下载单个文件到 destination。返回实际写入的字节数。"""
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    partial = destination + '.part'
    if resume and not os.path.exists(destination) and os.path.isfile(partial) and not os.path.islink(partial):
        os.replace(partial, destination)
    if os.path.isfile(destination) and os.stat(destination).st_nlink > 1:
        raise DownloadError('INVALID_INPUT', '缓存文件有其他硬链接：%s' % destination)
    existing = os.path.getsize(destination) if os.path.exists(destination) else 0
    expected = item.get('size')
    notify = item.get('notify', lambda received: None)
    if resume and expected is not None and existing == expected:
        _log('skip %s（已完整，%d 字节）' % (item['name'], existing))
        notify(existing)
        return existing

    headers = {}
    mode = 'wb'
    if resume and existing > 0:
        headers['range'] = 'bytes=%d-' % existing
        mode = 'ab'
    written = existing if mode == 'ab' else 0
    try:
        response = _request(item['url'], headers)
    except urllib.error.HTTPError as error:
        if error.code == 416 and mode == 'ab':
            # 本地已经比远端还长：当作损坏，重下。
            _log('本地分段无效（416），重新下载 %s' % item['name'])
            return download_one(item, destination, resume=False)
        raise DownloadError(
            'UPSTREAM_ERROR',
            '下载 %s 失败：HTTP %s' % (item['url'], error.code),
            {'retryable': error.code >= 500},
        )
    except urllib.error.URLError as error:
        raise DownloadError(
            'UPSTREAM_ERROR',
            '连不上 %s：%s' % (item['url'], error.reason),
            {'retryable': True},
        )

    with response:
        if mode == 'ab' and response.status != 206:
            # 服务器不支持 Range：从头写，避免拼出坏文件。
            _log('服务器不支持 Range，从头下载 %s' % item['name'])
            mode = 'wb'
            written = 0
        elif mode == 'ab' and not (response.headers.get('content-range') or '').startswith('bytes %d-' % existing):
            raise DownloadError('UPSTREAM_ERROR', '服务器返回的断点位置与本地文件不一致。', {'retryable': True})
        total = _content_length(response)
        initial_bytes = written
        started = time.time()
        last_report = 0.0
        with open(destination, mode, buffering=0) as handle:
            while True:
                chunk = response.read(CHUNK)
                if not chunk:
                    break
                if handle.write(chunk) != len(chunk):
                    raise OSError('未能写入整个下载分片')
                written += len(chunk)
                now = time.time()
                if now - last_report >= 1:
                    last_report = now
                    notify(written)
                    speed = written / max(now - started, 1e-6) / (1024 * 1024)
                    suffix = ' / %d' % total if total else ''
                    _log('%s %d%s 字节（%.1f MB/s）' % (item['name'], written, suffix, speed))
    if (expected is not None and written != expected) or (total is not None and written - initial_bytes != total):
        raise DownloadError(
            'UPSTREAM_ERROR',
            '%s 收到的字节数不符：%d / %d（可续传）' %
            (item['name'], written, expected if expected is not None else initial_bytes + total),
            {'retryable': True},
        )
    notify(written)
    return written


# --------------------------------------------------------------------------- #
# 解压
# --------------------------------------------------------------------------- #


def _safe_path(root, name):
    normalized = name.replace('\\', '/')
    parts = [part for part in normalized.split('/') if part and part != '.']
    if not parts or normalized.startswith('/') or '..' in parts or any(':' in part for part in parts):
        raise DownloadError('UPSTREAM_ERROR', '下载或解压路径不合法：%s' % name)
    path = os.path.join(os.path.realpath(root), *parts)
    if os.path.normcase(os.path.realpath(path)) != os.path.normcase(path):
        raise DownloadError('INVALID_INPUT', '目标路径包含符号链接：%s' % path)
    return path


def _safe_members(root, names):
    for name in names:
        if name not in ('.', './'):
            _safe_path(root, name)


def _common_prefix(names):
    """所有条目共有的第一层目录；不唯一时返回空串。"""
    tops = set()
    for name in names:
        normalized = name.replace('\\', '/').lstrip('./')
        if normalized in ('', '.'):
            continue
        tops.add(normalized.split('/')[0])
        if len(tops) > 1:
            return ''
    if len(tops) == 1:
        only = tops.pop()
        for name in names:
            normalized = name.replace('\\', '/').lstrip('./')
            if normalized and '/' not in normalized:
                return ''
        return only
    return ''


def extract_archive(archive_path, target_dir, strip_prefix=True):
    """解压到 target_dir，自动剥掉单层顶层目录。返回解压出的文件数。"""
    lower = archive_path.lower()
    if lower.endswith('.zip'):
        with zipfile.ZipFile(archive_path) as archive:
            names = archive.namelist()
            _safe_members(target_dir, names)
            prefix = _common_prefix(names) if strip_prefix else ''
            count = 0
            for name in names:
                if name.endswith('/'):
                    continue
                relative = name[len(prefix) + 1:] if prefix else name
                if not relative:
                    continue
                destination = _safe_path(target_dir, relative)
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                temporary = tempfile.NamedTemporaryFile(dir=os.path.dirname(destination), suffix='.tmp', delete=False)
                try:
                    with temporary, archive.open(name) as source:
                        shutil.copyfileobj(source, temporary, CHUNK)
                    os.replace(temporary.name, destination)
                finally:
                    if os.path.exists(temporary.name):
                        os.unlink(temporary.name)
                count += 1
            return count
    if lower.endswith(('.tar', '.tar.gz', '.tgz', '.tar.bz2')):
        mode = 'r:bz2' if lower.endswith('.tar.bz2') else ('r:gz' if lower.endswith(('.tar.gz', '.tgz')) else 'r')
        with tarfile.open(archive_path, mode) as archive:
            members = [member for member in archive.getmembers() if member.isfile()]
            names = [member.name for member in members]
            _safe_members(target_dir, names)
            prefix = _common_prefix(names) if strip_prefix else ''
            count = 0
            for member in members:
                relative = member.name[len(prefix) + 1:] if prefix else member.name
                if not relative:
                    continue
                destination = _safe_path(target_dir, relative)
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                source = archive.extractfile(member)
                if source is None:
                    continue
                with source, open(destination, 'wb') as sink:
                    shutil.copyfileobj(source, sink, CHUNK)
                count += 1
            return count
    _log('不是压缩包，原样保留：%s' % archive_path)
    return 0


def is_archive(name):
    return name.lower().endswith(ARCHIVE_SUFFIXES)


def _archive_target(dataset, archive, stage):
    name = os.path.basename(archive).lower()
    if dataset == 'camels_ch' and name == 'camels_ch.zip':
        return _safe_path(stage, 'CAMELS_CH/camels_ch/camels_ch'), True
    if dataset == 'camels_us' and name.endswith('.zip'):
        if name.startswith(('basin_set_full_res', 'basin_timeseries_v1p2_')):
            return _safe_path(stage, 'CAMELS_US/' + os.path.basename(archive)[:-4]), False
        if name.startswith('camels_attributes'):
            return _safe_path(stage, 'CAMELS_US'), True
    return stage, True


def _publish_extracted(stage, target):
    for directory, _, files in os.walk(stage):
        for file in files:
            source = os.path.join(directory, file)
            relative = os.path.relpath(source, stage)
            if relative.replace('\\', '/').split('/')[0] == '_download':
                raise DownloadError('UPSTREAM_ERROR', '发布包与下载缓存目录冲突。')
            destination = _safe_path(target, relative)
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            os.replace(source, destination)


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #


def run_public_download(params):
    dataset = params.get('dataset')
    source = params.get('source') or {}
    target_path = params.get('targetPath')
    if not isinstance(dataset, str) or not dataset:
        raise DownloadError('INVALID_INPUT', '缺少 dataset。')
    if not isinstance(target_path, str) or not os.path.isabs(target_path):
        raise DownloadError('INVALID_INPUT', 'targetPath 必须是绝对路径。')
    resume = params.get('resume') is not False
    keep_archives = params.get('keepArchives') is True

    _progress('resolving')
    _log('解析 %s 的文件清单（%s）…' % (dataset, source.get('kind')))
    items = resolve_files(source)
    planned = sum(item['size'] for item in items) if all(item.get('size') is not None for item in items) else None
    _log('%d 个文件，%s' % (len(items), ('约 %d 字节' % planned) if planned else '体积未知'))

    target_path = _safe_path(os.path.dirname(target_path), os.path.basename(target_path))
    os.makedirs(target_path, exist_ok=True)
    download_dir = _safe_path(target_path, '_download')
    os.makedirs(download_dir, exist_ok=True)

    total_bytes = 0
    extracted_files = 0
    archives = []
    plain_files = []
    seen = set()
    for index, item in enumerate(items):
        name = os.path.basename(item['name'].replace('\\', '/'))
        destination = _safe_path(download_dir, name)
        if name in ('.unpacked',):
            raise DownloadError('UPSTREAM_ERROR', '发布文件名与解压缓存冲突。')
        filename_key = os.path.normcase(name)
        if filename_key in seen:
            raise DownloadError('UPSTREAM_ERROR', '发布清单包含重复文件名：%s' % name)
        seen.add(filename_key)

        def notify(received):
            _progress('downloading', file=name, received=total_bytes + received, total=planned,
                      filesDone=index, filesTotal=len(items))

        notify(os.path.getsize(destination) if resume and os.path.isfile(destination) else 0)
        total_bytes += download_one(dict(item, notify=notify), destination, resume=resume)
        if is_archive(item['name']):
            archives.append(destination)
        else:
            plain_files.append(destination)

    stage = _safe_path(download_dir, '.unpacked')
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    os.makedirs(stage)
    dataset_file_count = len(plain_files) + len(archives)
    for index, archive in enumerate(archives):
        _progress('extracting', file=os.path.basename(archive), received=total_bytes, total=total_bytes,
                  filesDone=index, filesTotal=dataset_file_count)
        _log('解压 %s …' % os.path.basename(archive))
        destination, strip = _archive_target(dataset, archive, stage)
        extracted_files += extract_archive(archive, destination, strip_prefix=strip)
    for index, file in enumerate(plain_files, start=len(archives)):
        name = os.path.basename(file)
        root_dir = {'camels_us': 'CAMELS_US', 'hysets': 'HYSETS'}.get(dataset)
        relative = root_dir + '/' + name if root_dir else name
        _progress('extracting', file=name, received=total_bytes, total=total_bytes,
                  filesDone=index, filesTotal=dataset_file_count)
        destination = _safe_path(stage, relative)
        os.makedirs(os.path.dirname(destination), exist_ok=True)
        shutil.copyfile(file, destination)

    _progress('publishing', received=total_bytes, total=total_bytes,
              filesDone=dataset_file_count, filesTotal=dataset_file_count)
    _publish_extracted(stage, target_path)
    shutil.rmtree(stage)
    if not keep_archives:
        for archive in archives:
            os.remove(archive)

    removed = keep_archives is not True and len(archives) > 0
    if os.path.isdir(download_dir) and not os.listdir(download_dir):
        os.rmdir(download_dir)

    return {
        'dataset': dataset,
        'path': target_path,
        'bytes': total_bytes,
        'files': len(items),
        'archives': len(archives),
        'cacheNames': [os.path.basename(file) for file in archives + plain_files],
        'extractedFiles': extracted_files,
        'removedArchives': removed,
        'downloadDir': None if not os.path.isdir(download_dir) else download_dir,
    }


def main(argv):
    if len(argv) < 2:
        sys.stderr.write('usage: public_download.py <request.json>\n')
        return 2
    try:
        with open(argv[1], 'r', encoding='utf-8') as handle:
            request = json.load(handle)
    except (OSError, ValueError) as error:
        sys.stdout.write(json.dumps({
            'ok': False,
            'schemaVersion': ENVELOPE_SCHEMA_VERSION,
            'error': {'code': 'INVALID_INPUT', 'message': '读请求失败：%s' % error,
                      'retryable': False, 'details': {}},
        }, ensure_ascii=False) + '\n')
        return 2

    params = request.get('params') or {}
    try:
        data = run_public_download(params)
    except DownloadError as error:
        sys.stdout.write(json.dumps({
            'ok': False,
            'schemaVersion': ENVELOPE_SCHEMA_VERSION,
            'error': {
                'code': error.code,
                'message': error.message,
                'retryable': bool(error.details.get('retryable')),
                'details': error.details,
            },
        }, ensure_ascii=False) + '\n')
        return 1
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让栈打到 stdout
        sys.stdout.write(json.dumps({
            'ok': False,
            'schemaVersion': ENVELOPE_SCHEMA_VERSION,
            'error': {'code': 'INTERNAL', 'message': '%s: %s' % (type(error).__name__, error),
                      'retryable': False, 'details': {}},
        }, ensure_ascii=False) + '\n')
        return 1

    sys.stdout.write(json.dumps({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': data,
        'artifacts': [],
        'warnings': [],
    }, ensure_ascii=False) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
