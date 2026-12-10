#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`python/public_download.py` 的单元测试（specs/11 §2.3）。

只测纯逻辑与本地文件：**不发真实网络请求**。网络解析器（zenodo/figshare/
dataverse/hydroshare/osf）用假响应注入 `_get_json`，验证「平台元数据 → 文件清单」
这一步的映射与失败信息；真正的下载/解压在本地临时目录里用自造压缩包验证。

跑法（系统 3.9 也能跑，文件只用标准库）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_public_download.py
"""

import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(REPO, 'src', 'packages', 'hydrodataset', 'python'))

import public_download as pd  # noqa: E402


class CommonPrefixTest(unittest.TestCase):
    def test_strips_single_top_directory(self):
        self.assertEqual(
            pd._common_prefix(['LamaH-CE/a.csv', 'LamaH-CE/sub/b.csv']),
            'LamaH-CE',
        )

    def test_keeps_flat_archives(self):
        self.assertEqual(pd._common_prefix(['a.csv', 'b.csv']), '')

    def test_mixed_tops_are_kept(self):
        self.assertEqual(pd._common_prefix(['A/a.csv', 'B/b.csv']), '')

    def test_single_file_at_root_disables_prefix(self):
        self.assertEqual(pd._common_prefix(['LamaH-CE/a.csv', 'README']), '')


class SafeMembersTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='hydro-safe-members-')

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_rejects_absolute(self):
        with self.assertRaises(pd.DownloadError) as ctx:
            pd._safe_members(self.root, ['/etc/passwd'])
        self.assertEqual(ctx.exception.code, 'UPSTREAM_ERROR')

    def test_rejects_traversal(self):
        with self.assertRaises(pd.DownloadError):
            pd._safe_members(self.root, ['ok/a.csv', '../evil.csv'])

    def test_accepts_normal(self):
        pd._safe_members(self.root, ['ok/a.csv', 'ok/sub/b.csv'])


class ArchiveDetectionTest(unittest.TestCase):
    def test_suffixes(self):
        for name in ('a.zip', 'a.tar', 'a.tar.gz', 'a.tgz', 'a.tar.bz2', 'A.ZIP'):
            self.assertTrue(pd.is_archive(name), name)

    def test_data_files_are_not_archives(self):
        for name in ('a.csv', 'a.nc', 'a.txt', 'a.json'):
            self.assertFalse(pd.is_archive(name), name)


class ExtractTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='public-download-')
        self.addCleanup(shutil.rmtree, self.root, True)

    def _zip(self, name, members):
        path = os.path.join(self.root, name)
        with zipfile.ZipFile(path, 'w') as archive:
            for member_name, content in members.items():
                archive.writestr(member_name, content)
        return path

    def test_zip_single_top_directory_is_stripped(self):
        archive = self._zip('CAMELS_US.zip', {
            'CAMELS_US/attributes.csv': 'basin,area\n1,2\n',
            'CAMELS_US/timeseries/1D/1.csv': 'time,flow\n',
        })
        target = os.path.join(self.root, 'out')
        os.makedirs(target)
        count = pd.extract_archive(archive, target)
        self.assertEqual(count, 2)
        self.assertTrue(os.path.exists(os.path.join(target, 'attributes.csv')))
        self.assertTrue(os.path.exists(os.path.join(target, 'timeseries', '1D', '1.csv')))
        self.assertFalse(os.path.exists(os.path.join(target, 'CAMELS_US')))

    def test_zip_flat_is_kept(self):
        archive = self._zip('flat.zip', {'a.csv': 'x', 'sub/b.csv': 'y'})
        target = os.path.join(self.root, 'out2')
        os.makedirs(target)
        pd.extract_archive(archive, target)
        self.assertTrue(os.path.exists(os.path.join(target, 'a.csv')))
        self.assertTrue(os.path.exists(os.path.join(target, 'sub', 'b.csv')))

    def test_tar_gz_is_supported(self):
        archive = os.path.join(self.root, 'data.tar.gz')
        payload = os.path.join(self.root, 'payload')
        os.makedirs(os.path.join(payload, 'DATA'))
        with open(os.path.join(payload, 'DATA', 'x.csv'), 'w', encoding='utf-8') as handle:
            handle.write('time,flow\n')
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(os.path.join(payload, 'DATA'), arcname='DATA')
        target = os.path.join(self.root, 'out3')
        os.makedirs(target)
        count = pd.extract_archive(archive, target)
        self.assertEqual(count, 1)
        self.assertTrue(os.path.exists(os.path.join(target, 'x.csv')))

    def test_non_archive_is_left_alone(self):
        path = os.path.join(self.root, 'raw.csv')
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('time,flow\n')
        target = os.path.join(self.root, 'out4')
        os.makedirs(target)
        self.assertEqual(pd.extract_archive(path, target), 0)


class ResolverTest(unittest.TestCase):
    def setUp(self):
        self.original = pd._get_json
        self.addCleanup(setattr, pd, '_get_json', self.original)

    def test_unknown_kind_is_invalid_input(self):
        with self.assertRaises(pd.DownloadError) as ctx:
            pd.resolve_files({'kind': 'ftp'})
        self.assertEqual(ctx.exception.code, 'INVALID_INPUT')
        self.assertIn('zenodo', ctx.exception.details.get('hint', ''))

    def test_zenodo_maps_files(self):
        pd._get_json = lambda url: {
            'files': [
                {'key': 'a.zip', 'size': 10, 'links': {'self': 'https://z/a.zip'}},
                {'key': 'b.tar.gz', 'size': 20, 'links': {'self': 'https://z/b.tar.gz'}},
            ]
        }
        files = pd.resolve_zenodo({'kind': 'zenodo', 'ref': '15529996'})
        self.assertEqual([item['name'] for item in files], ['a.zip', 'b.tar.gz'])
        self.assertEqual(files[0]['size'], 10)

    def test_zenodo_empty_listing_is_explained(self):
        pd._get_json = lambda url: {'files': []}
        with self.assertRaises(pd.DownloadError) as ctx:
            pd.resolve_zenodo({'kind': 'zenodo', 'ref': '15554735'})
        self.assertEqual(ctx.exception.code, 'UPSTREAM_ERROR')
        self.assertIn('文件清单为空', ctx.exception.message)
        self.assertIn('zenodo.org/records/15554735', ctx.exception.details.get('home', ''))

    def test_figshare_maps_download_url(self):
        pd._get_json = lambda url: {
            'files': [{'id': 1, 'name': 'NZ.zip', 'size': 99, 'download_url': 'https://f/1'}]
        }
        files = pd.resolve_figshare({'kind': 'figshare', 'ref': '28827644'})
        self.assertEqual(files[0]['url'], 'https://f/1')
        self.assertEqual(files[0]['size'], 99)

    def test_dataverse_builds_access_urls(self):
        pd._get_json = lambda url: {
            'data': {
                'latestVersion': {
                    'files': [
                        {'dataFile': {'id': 83017, 'filename': 'a.zip'}},
                        {'dataFile': {'id': 83018, 'filename': 'b.zip'}},
                    ]
                }
            }
        }
        files = pd.resolve_dataverse({
            'kind': 'dataverse',
            'host': 'dataverse.geus.dk',
            'ref': 'doi:10.22008/FK2/AZXSYP',
        })
        self.assertEqual(
            files[0]['url'],
            'https://dataverse.geus.dk/api/access/datafile/83017',
        )
        self.assertEqual(len(files), 2)

    def test_osf_uses_download_endpoint(self):
        files = pd.resolve_osf({'kind': 'osf', 'files': ['p8unw']})
        self.assertEqual(files[0]['url'], 'https://osf.io/download/p8unw/')

    def test_hydroshare_uses_zip_endpoint(self):
        files = pd.resolve_hydroshare({'kind': 'hydroshare', 'ref': '86117a5f'})
        self.assertTrue(files[0]['url'].endswith('/hsapi/resource/86117a5f/zip/'))

    def test_direct_keeps_url(self):
        files = pd.resolve_direct({'kind': 'direct', 'url': 'https://ceh/x.zip'})
        self.assertEqual(files[0]['name'], 'x.zip')


class RunDownloadTest(unittest.TestCase):
    """用假解析器 + 本地 zip 跑通 run_public_download 的整条链路。"""

    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='public-run-')
        self.addCleanup(shutil.rmtree, self.root, True)
        self.original_resolver = pd.RESOLVERS.get('zenodo')
        self.addCleanup(pd.RESOLVERS.__setitem__, 'zenodo', self.original_resolver)

    def test_downloads_extracts_and_removes_archive(self):
        source_zip = os.path.join(self.root, 'src.zip')
        with zipfile.ZipFile(source_zip, 'w') as archive:
            archive.writestr('CAMELS_US/attributes.csv', 'basin,area\n1,2\n')

        def fake_resolver(source):
            return [{'url': Path(source_zip).as_uri(), 'name': 'CAMELS_US.zip', 'size': os.path.getsize(source_zip)}]

        pd.RESOLVERS['zenodo'] = fake_resolver
        target = os.path.join(self.root, 'dataset', 'camels_us')
        data = pd.run_public_download({
            'dataset': 'camels_us',
            'source': {'kind': 'zenodo', 'ref': '15529996'},
            'targetPath': target,
        })
        self.assertEqual(data['dataset'], 'camels_us')
        self.assertEqual(data['files'], 1)
        self.assertEqual(data['archives'], 1)
        self.assertEqual(data['extractedFiles'], 1)
        self.assertTrue(data['removedArchives'])
        self.assertTrue(os.path.exists(os.path.join(target, 'attributes.csv')))
        self.assertIsNone(data['downloadDir'], '压缩包删掉后 _download 目录应当也清掉')

    def test_requires_absolute_target(self):
        with self.assertRaises(pd.DownloadError) as ctx:
            pd.run_public_download({'dataset': 'camels_us', 'targetPath': 'rel/path'})
        self.assertEqual(ctx.exception.code, 'INVALID_INPUT')

    def test_keep_archives_flag(self):
        source_zip = os.path.join(self.root, 'src2.zip')
        with zipfile.ZipFile(source_zip, 'w') as archive:
            archive.writestr('flat.csv', 'a\n')
        pd.RESOLVERS['zenodo'] = lambda source: [
            {'url': Path(source_zip).as_uri(), 'name': 'keep.zip', 'size': os.path.getsize(source_zip)}
        ]
        target = os.path.join(self.root, 'keep')
        data = pd.run_public_download({
            'dataset': 'x',
            'source': {'kind': 'zenodo', 'ref': '1'},
            'targetPath': target,
            'keepArchives': True,
        })
        self.assertFalse(data['removedArchives'])
        self.assertTrue(os.path.exists(os.path.join(target, '_download', 'keep.zip')))


class EnvelopeTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='public-env-')
        self.addCleanup(shutil.rmtree, self.root, True)

    def _run(self, request):
        path = os.path.join(self.root, 'req.json')
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(request, handle)
        original = sys.stdout
        sys.stdout = io.StringIO()
        try:
            code = pd.main(['public_download.py', path])
            raw = sys.stdout.getvalue()
        finally:
            sys.stdout = original
        return code, json.loads(raw.strip())

    def test_missing_request_file_exits_2(self):
        original = sys.stdout
        sys.stdout = io.StringIO()
        try:
            code = pd.main(['public_download.py', os.path.join(self.root, 'nope.json')])
            payload = json.loads(sys.stdout.getvalue().strip())
        finally:
            sys.stdout = original
        self.assertEqual(code, 2)
        self.assertFalse(payload['ok'])
        self.assertEqual(payload['error']['code'], 'INVALID_INPUT')

    def test_error_envelope_is_single_line_json(self):
        code, payload = self._run({
            'params': {'dataset': 'camels_us', 'targetPath': '/tmp/x',
                       'source': {'kind': 'ftp'}},
        })
        self.assertEqual(code, 1)
        self.assertFalse(payload['ok'])
        self.assertEqual(payload['error']['code'], 'INVALID_INPUT')

    def test_success_envelope_shape(self):
        original = pd.RESOLVERS.get('zenodo')
        self.addCleanup(pd.RESOLVERS.__setitem__, 'zenodo', original)
        source = os.path.join(self.root, 's.csv')
        with open(source, 'w', encoding='utf-8') as handle:
            handle.write('time,flow\n')
        pd.RESOLVERS['zenodo'] = lambda src: [
            {'url': Path(source).as_uri(), 'name': 'data.csv', 'size': os.path.getsize(source)}
        ]
        code, payload = self._run({
            'params': {'dataset': 'camels_us', 'targetPath': os.path.join(self.root, 't'),
                       'source': {'kind': 'zenodo', 'ref': '1'}},
        })
        self.assertEqual(code, 0)
        self.assertTrue(payload['ok'])
        self.assertEqual(payload['artifacts'], [])
        self.assertEqual(payload['warnings'], [])
        self.assertEqual(payload['data']['files'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
