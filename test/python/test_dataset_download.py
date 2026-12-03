#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/dataset_download.py`` 的单元测试（specs/11 TC-11-23…25 的 Python 侧）。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_dataset_download.py

硬约束：
    - 只用标准库 ``unittest``；**注入假 reader**，因此不依赖 hydrodataset，
      系统 python3（3.9.6）可直接跑通；
    - 被测脚本模块顶层不得 import hydrodataset（有单独用例守护）：那是 100+ MB
      的依赖，顶层导入会让"参数校验"也付出加载代价，且 3.9 装不上。
"""

import importlib.util
import os
import shutil
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydrodataset', 'python', 'dataset_download.py')
)
JS_LOGIC_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydrodataset', 'tools', 'dataset.logic.js')
)


def _load_module():
    """按路径加载被测脚本（不写入 sys.modules 的常规命名，避免污染）。"""
    spec = importlib.util.spec_from_file_location('dataset_download_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeReader(object):
    """最小 reader：只提供下载脚本用到的三个属性/方法。"""

    def __init__(self, object_ids=None, default_t_range=('1981-01-01', '2020-12-31'), license=None):
        self._ids = object_ids if object_ids is not None else ['b1', 'b2', 'b3']
        self.default_t_range = default_t_range
        if license is not None:
            self.license = license

    def read_object_ids(self):
        return self._ids


class BrokenReader(object):
    """`read_object_ids` 抛错的 reader：统计失败不得影响下载成功结论。"""

    default_t_range = ['2000-01-01', '2001-12-31']

    def read_object_ids(self):
        raise RuntimeError('sites 表损坏')


def _write_request(directory, params):
    """把 params 写进 request JSON，返回路径。"""
    import json

    path = os.path.join(directory, 'request.json')
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump({'schemaVersion': 1, 'operation': 'dataset_download', 'params': params},
                  handle, ensure_ascii=False)
    return path


class ModuleHygieneTest(unittest.TestCase):
    """模块顶层不得 import 上游重包（否则参数校验也要付 100+ MB 加载代价）。"""

    def test_top_level_imports_are_stdlib_only(self):
        with open(SCRIPT_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        head = source.split('def main', 1)[0]
        for forbidden in ('import hydrodataset', 'from hydrodataset', 'import xarray', 'import numpy'):
            self.assertNotIn(forbidden, head, '顶层不得 %s（应惰性导入）' % forbidden)

    def test_downloadable_datasets_match_js_side(self):
        """Python 的 AUTO_DOWNLOAD_DATASETS 必须与 JS 的 AUTO_DOWNLOAD_READERS 一致。"""
        module = _load_module()
        with open(JS_LOGIC_PATH, 'r', encoding='utf-8') as handle:
            js = handle.read()
        self.assertIn('AUTO_DOWNLOAD_READERS', js)
        for name in module.AUTO_DOWNLOAD_DATASETS:
            self.assertIn("'%s'" % name, js, 'JS 侧缺少可下载数据集 %s' % name)


class ParameterValidationTest(unittest.TestCase):
    """参数与路径校验：全部是 INVALID_INPUT + 退出码 2。"""

    def setUp(self):
        self.module = _load_module()
        self.tmp = tempfile.mkdtemp(prefix='hds-download-')

    def tearDown(self):
        import shutil

        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, params):
        # 拦截 stdout/stderr，避免测试输出污染终端；只看退出码与信封结构。
        import contextlib
        import io as _io

        request_path = _write_request(self.tmp, params)
        captured = _io.StringIO()
        with contextlib.redirect_stdout(captured):
            code = self.module.main(['dataset_download.py', request_path])
        return code, captured.getvalue().strip()

    def test_missing_request_file_argument(self):
        import contextlib
        import io as _io

        captured = _io.StringIO()
        with contextlib.redirect_stdout(captured):
            code = self.module.main(['dataset_download.py'])
        self.assertEqual(code, 2)
        self.assertIn('INVALID_INPUT', captured.getvalue())

    def test_dataset_not_downloadable(self):
        code, out = self._run({'dataset': 'camels_us', 'targetPath': os.path.join(self.tmp, 'x')})
        self.assertEqual(code, 2)
        self.assertIn('INVALID_INPUT', out)
        self.assertIn('caravan', out)

    def test_target_must_be_absolute(self):
        code, out = self._run({'dataset': 'caravan', 'targetPath': 'relative/dir'})
        self.assertEqual(code, 2)
        self.assertIn('绝对路径', out)

    def test_missing_dataset_field(self):
        code, out = self._run({'targetPath': os.path.join(self.tmp, 'x')})
        self.assertEqual(code, 2)
        self.assertIn('dataset', out)


class DownloadBehaviourTest(unittest.TestCase):
    """注入假 reader 后跑通成功路径。"""

    def setUp(self):
        self.module = _load_module()
        self.tmp = tempfile.mkdtemp(prefix='hds-download-ok-')
        os.makedirs(os.path.join(self.tmp, 'data', 'sub'))
        with open(os.path.join(self.tmp, 'data', 'sub', 'a.csv'), 'w', encoding='utf-8') as handle:
            handle.write('time,flow\n2020-01-01,1\n')

    def tearDown(self):
        import shutil

        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_and_decode(self, reader):
        import contextlib
        import io as _io
        import json

        self.module._construct_reader = lambda dataset, target: reader
        target = os.path.join(self.tmp, 'data')
        request_path = _write_request(self.tmp, {'dataset': 'caravan', 'targetPath': target})
        captured = _io.StringIO()
        with contextlib.redirect_stdout(captured):
            code = self.module.main(['dataset_download.py', request_path])
        payload = json.loads(captured.getvalue().strip())
        return code, payload

    def test_success_reports_bytes_files_and_basin_count(self):
        code, payload = self._run_and_decode(FakeReader())
        self.assertEqual(code, 0)
        self.assertTrue(payload['ok'])
        data = payload['data']
        self.assertEqual(data['dataset'], 'caravan')
        self.assertEqual(data['files'], 1)
        self.assertGreater(data['bytes'], 0)
        self.assertEqual(data['basinCount'], 3)
        self.assertEqual(data['timeRange'], ['1981-01-01', '2020-12-31'])
        # 上游没声明 license → 必须给 warning，而不是假装知道
        self.assertIsNone(data['license'])
        self.assertTrue(any('license' in warn for warn in payload['warnings']))

    def test_failed_basin_count_does_not_fail_download(self):
        code, payload = self._run_and_decode(BrokenReader())
        self.assertEqual(code, 0)
        self.assertIsNone(payload['data']['basinCount'])
        self.assertTrue(any('流域数' in warn for warn in payload['warnings']))
        self.assertEqual(payload['data']['timeRange'], ['2000-01-01', '2001-12-31'])

    def test_missing_reader_module_maps_to_env_not_ready(self):
        """未注入时真的去 import hydrodataset：缺包必须是 ENV_NOT_READY 而不是 INTERNAL。"""
        code, payload = self._run_and_decode_original()
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertIn(payload['error']['code'], ('ENV_NOT_READY', 'UPSTREAM_ERROR'))

    def _run_and_decode_original(self):
        import contextlib
        import io as _io
        import json

        target = os.path.join(self.tmp, 'data')
        request_path = _write_request(self.tmp, {'dataset': 'caravan', 'targetPath': target})
        captured = _io.StringIO()
        with contextlib.redirect_stdout(captured):
            code = self.module.main(['dataset_download.py', request_path])
        return code, json.loads(captured.getvalue().strip())


class MeasureTest(unittest.TestCase):
    """`_measure` 只统计真实文件，不跟随符号链接。"""

    def test_measure_counts_files_recursively(self):
        module = _load_module()
        root = tempfile.mkdtemp(prefix='hds-measure-')
        try:
            os.makedirs(os.path.join(root, 'a', 'b'))
            for relative, size in (('one.txt', 10), (os.path.join('a', 'two.txt'), 20),
                                   (os.path.join('a', 'b', 'three.txt'), 30)):
                with open(os.path.join(root, relative), 'wb') as handle:
                    handle.write(b'x' * size)
            total, count = module._measure(root)
            self.assertEqual(count, 3)
            self.assertEqual(total, 60)
        finally:
            import shutil

            shutil.rmtree(root, ignore_errors=True)

    def test_measure_missing_directory_is_zero(self):
        module = _load_module()
        self.assertEqual(module._measure(os.path.join(tempfile.gettempdir(), 'definitely-missing-xyz')), (0, 0))


class _FakeResponse(object):
    """假 HTTP 响应：只实现 ``_resumable_download`` 用到的那几个接口。"""

    def __init__(self, payload, status=200):
        self._payload = payload
        self.status = status
        self._offset = 0

    def read(self, size=-1):
        if size is None or size < 0:
            chunk = self._payload[self._offset:]
        else:
            chunk = self._payload[self._offset:self._offset + size]
        self._offset += len(chunk)
        return chunk

    def getcode(self):
        return self.status

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


class _FakeOpener(object):
    def __init__(self, payload, status=200):
        self.payload = payload
        self.status = status
        self.requests = []

    def __call__(self, request):
        self.requests.append(request)
        return _FakeResponse(self.payload, self.status)


class ResumableDownloadTest(unittest.TestCase):
    """断点续传：(a) 中断可续、(b) 服务器忽略 Range 时从头写、(c) 大小不符可重试。"""

    PAYLOAD = bytes(range(256)) * 4  # 1024 字节，够跨多个 chunk

    def setUp(self):
        self.module = _load_module()
        self.root = tempfile.mkdtemp(prefix='caravan-resume-')
        self.addCleanup(shutil.rmtree, self.root, True)
        self.target = os.path.join(self.root, 'datasets', 'caravan')
        os.makedirs(self.target)
        # 用一个小清单替代 11.7 GiB 的真身：只换体积，路径规则一致。
        self.manifest = {
            'caravan': {
                'url': 'https://example.invalid/Caravan.zip',
                'bytes': len(self.PAYLOAD),
                'filename': 'Caravan.zip',
                'parentLevels': 2,
            },
        }
        self._saved = self.module.DOWNLOAD_MANIFEST
        self.module.DOWNLOAD_MANIFEST = self.manifest
        self._saved_free = self.module._free_bytes
        self.module._free_bytes = lambda _path: 10 ** 12
        self.addCleanup(self._restore)

    def _restore(self):
        self.module.DOWNLOAD_MANIFEST = self._saved
        self.module._free_bytes = self._saved_free

    def _zip_path(self):
        return os.path.join(self.root, 'Caravan.zip')

    def test_fresh_download_writes_whole_file(self):
        opener = _FakeOpener(self.PAYLOAD)
        info = self.module._resumable_download(
            'caravan', self.target, opener=opener, chunk_size=100)
        self.assertEqual(info['resumedFrom'], 0)
        self.assertFalse(info['skipped'])
        self.assertEqual(info['bytes'], len(self.PAYLOAD))
        with open(self._zip_path(), 'rb') as handle:
            self.assertEqual(handle.read(), self.PAYLOAD)
        self.assertFalse(os.path.exists(self._zip_path() + '.part'), '完成后不得留分片')
        self.assertIsNone(opener.requests[0].get_header('Range'),
                          '从头下载不应带 Range 头')

    def test_complete_zip_is_skipped_without_network(self):
        with open(self._zip_path(), 'wb') as handle:
            handle.write(self.PAYLOAD)
        opener = _FakeOpener(b'')
        info = self.module._resumable_download('caravan', self.target, opener=opener)
        self.assertTrue(info['skipped'])
        self.assertEqual(opener.requests, [], '已完整时不得再联网')

    def test_resume_from_part_uses_range(self):
        half = len(self.PAYLOAD) // 2
        with open(self._zip_path() + '.part', 'wb') as handle:
            handle.write(self.PAYLOAD[:half])
        opener = _FakeOpener(self.PAYLOAD[half:], status=206)
        info = self.module._resumable_download(
            'caravan', self.target, opener=opener, chunk_size=64)
        self.assertEqual(info['resumedFrom'], half)
        self.assertEqual(info['bytes'], len(self.PAYLOAD))
        with open(self._zip_path(), 'rb') as handle:
            self.assertEqual(handle.read(), self.PAYLOAD, '续传结果必须与整包一致')
        self.assertEqual(opener.requests[0].get_header('Range'), 'bytes=%d-' % half)

    def test_server_ignoring_range_restarts_cleanly(self):
        half = len(self.PAYLOAD) // 2
        with open(self._zip_path() + '.part', 'wb') as handle:
            handle.write(self.PAYLOAD[:half])
        # 服务器回 200 + 整个包：必须丢弃旧分片，而不是把整包追加到半包后面
        opener = _FakeOpener(self.PAYLOAD, status=200)
        info = self.module._resumable_download(
            'caravan', self.target, opener=opener, chunk_size=128)
        self.assertEqual(info['resumedFrom'], 0)
        with open(self._zip_path(), 'rb') as handle:
            self.assertEqual(handle.read(), self.PAYLOAD)

    def test_short_download_keeps_part_and_is_retryable(self):
        opener = _FakeOpener(self.PAYLOAD[:100], status=200)
        with self.assertRaises(self.module.HydroError) as caught:
            self.module._resumable_download('caravan', self.target, opener=opener, chunk_size=64)
        error = caught.exception
        self.assertEqual(error.code, 'UPSTREAM_ERROR')
        self.assertTrue(error.retryable, '网络截断必须可重试')
        self.assertTrue(os.path.exists(self._zip_path() + '.part'), '必须保留分片以便续传')
        self.assertFalse(os.path.exists(self._zip_path()), '不完整时不得生成正式文件')

    def test_insufficient_disk_is_refused_before_download(self):
        self.module._free_bytes = lambda _path: 1024
        opener = _FakeOpener(self.PAYLOAD)
        with self.assertRaises(self.module.HydroError) as caught:
            self.module._resumable_download('caravan', self.target, opener=opener)
        self.assertEqual(caught.exception.code, 'INTERNAL')
        self.assertIn('磁盘空间不足', caught.exception.message)
        self.assertEqual(opener.requests, [], '空间不够就不该开始下载')

    def test_unknown_dataset_has_no_manifest(self):
        with self.assertRaises(self.module.HydroError) as caught:
            self.module._resumable_download('camels_us', self.target)
        self.assertEqual(caught.exception.code, 'INVALID_INPUT')


if __name__ == '__main__':
    unittest.main(verbosity=2)