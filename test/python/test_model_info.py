#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`model_info.py` 的单元测试（specs/15 §2.1 / TC-15-26…32）。

两条运行方式都要能跑：
- 系统 python3（没有 hydromodel/numba）——只跑源码卫生、参数校验与「缺依赖怎么报」；
- 插件 venv（完整依赖）——额外跑真实清单与参数范围的交叉校验。
依赖上游的用例统一用 ``skipUnless`` 守卫。
"""

import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))
PKG_PYTHON = os.path.join(REPO_ROOT, 'src', 'packages', 'hydromodel', 'python')
MODELS_JS = os.path.join(REPO_ROOT, 'src', 'packages', 'hydromodel', 'models.js')
INFO_PATH = os.path.join(PKG_PYTHON, 'model_info.py')

if PKG_PYTHON not in sys.path:
    sys.path.insert(0, PKG_PYTHON)

import model_info  # noqa: E402


def _has(*modules):
    try:
        for name in modules:
            __import__(name)
    except Exception:
        return False
    return True


HAVE_HYDROMODEL = _has('hydromodel.models.model_dict', 'numba', 'spotpy')

# JS 侧静态目录（`src/packages/hydromodel/models.js`）的期望值。
# 这份期望表是**手写**的：上游若改名/加模型，这里的交叉校验会先红，
# 提醒我们同步 JS 常量，而不是让工具在真机上悄悄少一个模型。
EXPECTED_MODELS = {
    'xaj': 15,
    'xaj_mz': 15,
    'gr1a': 1,
    'gr2m': 2,
    'gr3j': 3,
    'gr4j': 4,
    'gr5j': 5,
    'gr6j': 6,
    'hymod': 5,
    'dhf': 18,
    'xaj_slw': 26,
    'semi_xaj': None,
    'unit_hydrograph': None,
    'categorized_unit_hydrograph': None,
}


def _write_request(directory, payload):
    path = os.path.join(directory, 'request.json')
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle)
    return path


class _Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix='model-info-test-')
        self._stdout = sys.stdout

    def tearDown(self):
        sys.stdout = self._stdout
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _run(self, params, argv_override=None):
        buffer = io.StringIO()
        sys.stdout = buffer
        try:
            if argv_override is None:
                path = _write_request(self._tmp, {'schemaVersion': 1, 'operation': 'model_info', 'params': params})
                code = model_info.main(['model_info.py', path])
            else:
                code = model_info.main(argv_override)
            captured = buffer.getvalue()
        finally:
            sys.stdout = self._stdout
        return code, captured


class ModuleHygieneTest(unittest.TestCase):
    def test_no_toplevel_third_party_imports(self):
        with open(INFO_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        for module in ('hydromodel', 'numba', 'spotpy', 'numpy', 'pandas', 'xarray'):
            pattern = re.compile(r'^import\s+%s' % re.escape(module), re.MULTILINE)
            self.assertIsNone(
                pattern.search(source),
                'model_info.py 顶层不得 import %s（否则参数校验也依赖上游包）' % module,
            )

    def test_required_imports_only_marks_deap_optional(self):
        flags = dict(model_info.REQUIRED_IMPORTS)
        self.assertEqual(flags.get('deap'), True, 'deap 只服务 GA，必须标 optional')
        for name in ('hydromodel.models.model_dict', 'numba', 'spotpy', 'scipy', 'hydroutils'):
            self.assertEqual(flags.get(name), False, '%s 是必需依赖' % name)

    def test_js_model_table_covers_every_python_model_id(self):
        """JS 静态表必须覆盖上游全部注册名（漏一个 = 真机上少一个可选项）。"""
        with open(MODELS_JS, 'r', encoding='utf-8') as handle:
            text = handle.read()
        js_ids = set(re.findall(r"id:\s*'([a-z0-9_]+)'", text))
        self.assertTrue(set(EXPECTED_MODELS).issubset(js_ids), 'models.js 缺少：%s' % (set(EXPECTED_MODELS) - js_ids))


class ParameterValidationTest(_Base):
    def test_missing_request_file(self):
        code, out = self._run({}, argv_override=['model_info.py'])
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(out)['error']['code'], 'INVALID_INPUT')

    def test_request_file_not_found(self):
        code, out = self._run({}, argv_override=['model_info.py', os.path.join(self._tmp, 'nope.json')])
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(out)['error']['code'], 'INVALID_INPUT')

    def test_request_file_bad_json(self):
        path = os.path.join(self._tmp, 'bad.json')
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('{oops')
        code, out = self._run({}, argv_override=['model_info.py', path])
        self.assertEqual(code, 2)
        self.assertIn('无法读取请求文件', json.loads(out)['error']['message'])

    def test_params_must_be_object(self):
        code, out = self._run([1, 2])
        self.assertEqual(code, 2)
        self.assertIn('params 必须是对象', json.loads(out)['error']['message'])

    def test_unknown_op(self):
        code, out = self._run({'op': 'rate'})
        self.assertEqual(code, 2)
        error = json.loads(out)['error']
        self.assertEqual(error['code'], 'INVALID_INPUT')
        self.assertIn('rate', error['message'])

    def test_describe_requires_model(self):
        code, out = self._run({'op': 'describe'})
        self.assertEqual(code, 2)
        self.assertIn('model', json.loads(out)['error']['message'])


@unittest.skipUnless(HAVE_HYDROMODEL, '需要 hydromodel + numba + spotpy（插件 venv）')
class UpstreamCatalogTest(_Base):
    def _data(self, params):
        code, out = self._run(params)
        self.assertEqual(code, 0, out)
        payload = json.loads(out)
        self.assertTrue(payload['ok'], payload)
        return payload

    def test_list_matches_expected_models(self):
        payload = self._data({'op': 'list'})
        models = {item['id']: item['nParams'] for item in payload['data']['models']}
        self.assertEqual(models, EXPECTED_MODELS)

    def test_list_reports_six_user_losses(self):
        payload = self._data({'op': 'list'})
        self.assertEqual(sorted(payload['data']['losses']), sorted(['NSE', 'KGE', 'LOGNSE', 'RMSE', 'MSE', 'MAE']))

    def test_describe_gr4j_ranges(self):
        payload = self._data({'op': 'describe', 'model': 'gr4j'})
        data = payload['data']
        self.assertTrue(data['calibratable'])
        self.assertIsNone(data['excludedReason'])
        names = [item['name'] for item in data['parameters']]
        self.assertEqual(names, ['x1', 'x2', 'x3', 'x4'])
        by_name = {item['name']: item for item in data['parameters']}
        self.assertEqual((by_name['x1']['min'], by_name['x1']['max']), (100.0, 1200.0))
        self.assertEqual((by_name['x2']['min'], by_name['x2']['max']), (-5.0, 3.0))

    def test_describe_xaj_keeps_upstream_param_order(self):
        payload = self._data({'op': 'describe', 'model': 'xaj'})
        names = [item['name'] for item in payload['data']['parameters']]
        self.assertEqual(names[:5], ['K', 'B', 'IM', 'UM', 'LM'])
        self.assertEqual(len(names), 15)

    def test_describe_model_without_param_range_is_not_calibratable(self):
        payload = self._data({'op': 'describe', 'model': 'semi_xaj'})
        self.assertFalse(payload['data']['calibratable'])
        self.assertEqual(payload['data']['excludedReason'], 'no-param-range')
        self.assertEqual(payload['data']['parameters'], [])
        self.assertTrue(any('参数范围表' in item for item in payload['warnings']))

    def test_describe_unknown_model_lists_available(self):
        code, out = self._run({'op': 'describe', 'model': 'vic'})
        self.assertEqual(code, 2)
        error = json.loads(out)['error']
        self.assertEqual(error['code'], 'INVALID_INPUT')
        self.assertIn('vic', error['message'])
        self.assertEqual(len(error['details']['available']), 14)

    def test_check_reports_ready_and_deap_optional(self):
        payload = self._data({'op': 'check'})
        data = payload['data']
        self.assertTrue(data['ready'])
        self.assertEqual(data['missing'], [])
        flags = {item['name']: item for item in data['imports']}
        self.assertTrue(flags['numba']['ok'])
        self.assertFalse(flags['deap']['optional'] is False and flags['deap']['ok'])
        self.assertTrue(flags['deap']['optional'])


class MissingUpstreamTest(unittest.TestCase):
    """没有 hydromodel 的解释器上，list/describe 必须报 ENV_NOT_READY 而不是崩。"""

    @unittest.skipIf(HAVE_HYDROMODEL, '本机已装 hydromodel，跳过缺依赖分支')
    def test_list_reports_env_not_ready(self):
        buffer = io.StringIO()
        original = sys.stdout
        tmp = tempfile.mkdtemp(prefix='model-info-missing-')
        try:
            path = _write_request(tmp, {'schemaVersion': 1, 'params': {'op': 'list'}})
            sys.stdout = buffer
            code = model_info.main(['model_info.py', path])
            captured = buffer.getvalue()
        finally:
            sys.stdout = original
            shutil.rmtree(tmp, ignore_errors=True)
        self.assertEqual(code, 1)
        error = json.loads(captured)['error']
        self.assertEqual(error['code'], 'ENV_NOT_READY')
        self.assertIn('hydromodel', error['message'])


if __name__ == '__main__':
    unittest.main(verbosity=2)