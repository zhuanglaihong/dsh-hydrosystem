#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/convert.py`` 的单元测试 —— specs/09 的 TC-09-17 … TC-09-25。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_convert.py

硬约束（specs/09 §3.1）：
    - 只用标准库 ``unittest``；**注入假换算函数**，因此不依赖 hydroutils / numpy，
      系统 python3（3.9.6）可直接跑通；
    - 步长探测通过 ``interval_fn`` 注入；
    - 被测脚本模块顶层不得 import hydroutils（有单独用例守护）。

假换算函数刻意只用「每对单位一个常数因子」，这样往返自检必然精确通过；
TC-09-19 再注入一个**不对称**的假实现，验证往返自检真的能拦住"单位搞反"。
"""

import contextlib
import subprocess
import importlib.util
import io
import json
import math
import os
import re
import shutil
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'python', 'convert.py')
)
JS_LOGIC_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'tools', 'convert.logic.js')
)


def _load_script_module():
    spec = importlib.util.spec_from_file_location('convert_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


convert = _load_script_module()

# 与 specs/09 §2.3 一致的规范单位集合
EXPECTED_UNITS = ['m^3/s', 'ft^3/s', 'l/s', 'gal/s', 'mm/d', 'mm/h', 'in/d', 'in/h', 'mm', 'in']

# 假换算因子：volume<->depth 与同族换算都用常数（1 m^3/s 对 1000 km^2 = 0.0864 mm/d）
FACTORS = {
    ('m^3/s', 'mm/d'): 0.0864,
    ('mm/d', 'm^3/s'): 1.0 / 0.0864,
    ('m^3/s', 'l/s'): 1000.0,
    ('l/s', 'm^3/s'): 0.001,
    ('mm/d', 'mm/h'): 1.0 / 24.0,
    ('mm/h', 'mm/d'): 24.0,
    ('mm', 'in'): 1.0 / 25.4,
    ('in', 'mm'): 25.4,
    ('mm/d', 'mm/3h'): 0.125,
    ('mm/3h', 'mm/d'): 8.0,
    ('mm/2d', 'mm/d'): 0.5,
    ('mm/d', 'mm/2d'): 2.0,
}


class FakeConv(object):
    """可注入的假 ``streamflow_unit_conv``，并记录每次调用的参数。"""

    def __init__(self, factors=None):
        self.factors = dict(FACTORS if factors is None else factors)
        self.calls = []

    def __call__(self, data, area, target_unit, source_unit=None, area_unit='km^2'):
        self.calls.append({
            'data': list(data),
            'area': area,
            'target_unit': target_unit,
            'source_unit': source_unit,
            'area_unit': area_unit,
        })
        key = (source_unit, target_unit)
        if source_unit == target_unit:
            factor = 1.0
        elif key in self.factors:
            factor = self.factors[key]
        else:
            raise ValueError("Incompatible units for conversion: '%s' to '%s'" % (source_unit, target_unit))
        return [float(value) * factor for value in data]


class ConvertTestBase(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix='convert-', dir=HERE)
        self._request_seq = 0
        self.conv = FakeConv()

    def tearDown(self):
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    # ------------------------------------------------------------------
    # 夹具
    # ------------------------------------------------------------------

    def write_text(self, name, text):
        path = os.path.join(self.tmpdir, name)
        with open(path, 'w', encoding='utf-8', newline='') as handle:
            handle.write(text)
        return path

    def write_bytes(self, name, payload):
        path = os.path.join(self.tmpdir, name)
        with open(path, 'wb') as handle:
            handle.write(payload)
        return path

    def write_json(self, name, payload):
        return self.write_text(name, json.dumps(payload, ensure_ascii=False))

    def write_request(self, params, output_dir=None):
        self._request_seq += 1
        payload_params = dict(params)
        payload_params.setdefault('workspaceRoot', self.tmpdir)
        if output_dir is not None:
            payload_params['outputDir'] = output_dir
        payload = {
            'schemaVersion': 1,
            'operation': 'convert',
            'params': payload_params,
            'artifactDir': output_dir if output_dir is not None else self.tmpdir,
        }
        return self.write_json('request-%d.json' % self._request_seq, payload)

    def run_main(self, params, conv=None, interval_fn=None, output_dir=None):
        path = self.write_request(params, output_dir=output_dir)
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = convert.main(
                [SCRIPT_PATH, path],
                conv_fn=conv if conv is not None else self.conv,
                interval_fn=interval_fn,
            )
        text = out.getvalue().strip()
        self.assertEqual(len(text.splitlines()), 1, 'stdout 必须恰好一行 JSON，实际：%r' % text)
        return code, json.loads(text)

    def ok(self, params, **kwargs):
        code, envelope = self.run_main(params, **kwargs)
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope['ok'])
        return envelope

    def expect_error(self, params, expected_code, **kwargs):
        code, envelope = self.run_main(params, **kwargs)
        self.assertEqual(code, 2, envelope)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], expected_code, envelope['error'])
        return envelope['error']


# ----------------------------------------------------------------------
# TC-09-17：四个方向的换算数值与统计量
# ----------------------------------------------------------------------


class NumericConversionTest(ConvertTestBase):
    def test_tc_09_17_volume_to_depth(self):
        envelope = self.ok({
            'input': {'inline': [10.0, 20.0, 50.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        data = envelope['data']
        self.assertEqual(data['sourceUnit'], 'm^3/s')
        self.assertEqual(data['targetUnit'], 'mm/d')
        self.assertAlmostEqual(data['factor'], 0.0864, places=12)
        item = data['converted'][0]
        self.assertEqual(item['unit'], 'mm/d')
        self.assertEqual(item['samples'], 3)
        self.assertAlmostEqual(item['min'], 0.864, places=12)
        self.assertAlmostEqual(item['max'], 4.32, places=12)
        self.assertAlmostEqual(item['mean'], (0.864 + 1.728 + 4.32) / 3.0, places=12)
        self.assertEqual(len(item['inline']), 3)
        self.assertEqual(envelope['artifacts'], [], '不传 outputDir 时不得写产物')

    def test_tc_09_17b_depth_to_volume(self):
        envelope = self.ok({
            'input': {'inline': [1.0, 2.0], 'unit': 'mm/d'},
            'targetUnit': 'm^3/s',
            'area': 1000,
        })
        data = envelope['data']
        self.assertAlmostEqual(data['converted'][0]['min'], 1.0 / 0.0864, places=9)

    def test_tc_09_17c_same_family_needs_no_area(self):
        for params in (
            {'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'}, 'targetUnit': 'l/s'},
            {'input': {'inline': [24.0, 48.0], 'unit': 'mm/d'}, 'targetUnit': 'mm/h'},
            {'input': {'inline': [25.4, 50.8], 'unit': 'mm'}, 'targetUnit': 'in'},
        ):
            envelope = self.ok(params)
            self.assertEqual(envelope['data']['converted'][0]['samples'], 2)
            self.assertIn('inline', envelope['data']['converted'][0])

    def test_tc_09_17d_missing_values_are_kept_and_ignored_in_stats(self):
        path = self.write_json('q.json', {'q': [10.0, None, 20.0, None]})
        envelope = self.ok({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        data = envelope['data']
        item = data['converted'][0]
        self.assertEqual(item['samples'], 4, 'samples 是数据行数（含缺测）')
        self.assertEqual(item['nMissing'], 2)
        self.assertAlmostEqual(item['min'], 0.864, places=12)
        self.assertAlmostEqual(item['max'], 1.728, places=12)
        self.assertTrue(any('缺测' in line for line in envelope['warnings']), envelope['warnings'])

    def test_tc_09_17e_all_missing_fails(self):
        path = self.write_json('q.json', {'q': [None, None]})
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, 'DATA_PARSING_FAILED')
        self.assertIn('缺测', error['message'])

    def test_tc_09_17f_zero_and_negative_values_are_not_special(self):
        envelope = self.ok({
            'input': {'inline': [0.0, -10.0, 10.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        item = envelope['data']['converted'][0]
        self.assertAlmostEqual(item['min'], -0.864, places=12)
        self.assertAlmostEqual(item['max'], 0.864, places=12)


# ----------------------------------------------------------------------
# TC-09-18：面积形态与 areaUnit 透传
# ----------------------------------------------------------------------


class AreaTest(ConvertTestBase):
    def test_tc_09_18_constant_area_and_unit_are_passed_to_upstream(self):
        self.ok({
            'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 2.5,
            'areaUnit': 'ha',
        })
        call = self.conv.calls[0]
        self.assertEqual(call['area_unit'], 'ha')
        self.assertEqual(list(call['area']), [2.5])
        self.assertAlmostEqual(self.conv.calls[0]['data'][0], 1.0)

    def test_tc_09_18b_per_step_area_gives_null_factor_and_warning(self):
        envelope = self.ok({
            'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': {'inline': [1000.0, 500.0]},
        })
        self.assertIsNone(envelope['data']['factor'], '逐时步面积无法用一个 factor 表达')
        self.assertTrue(
            any('factor' in line for line in envelope['warnings']),
            envelope['warnings'],
        )

    def test_tc_09_18c_area_data_spec_single_value_is_constant(self):
        path = self.write_json('area.json', {'area': [1000.0]})
        envelope = self.ok({
            'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': {'path': path, 'column': 'area'},
        })
        self.assertAlmostEqual(envelope['data']['factor'], 0.0864, places=12)

    def test_tc_09_18d_area_length_mismatch_is_rejected_not_averaged(self):
        error = self.expect_error({
            'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': {'inline': [1000.0, 2000.0, 3000.0]},
        }, 'INVALID_INPUT')
        self.assertIn('area', json.dumps(error, ensure_ascii=False))

    def test_tc_09_18e_same_family_ignores_area(self):
        envelope = self.ok({
            'input': {'inline': [1.0, 2.0], 'unit': 'm^3/s'},
            'targetUnit': 'l/s',
            'area': 1000,
        })
        self.assertAlmostEqual(envelope['data']['factor'], 1000.0, places=12)


# ----------------------------------------------------------------------
# TC-09-19：往返一致性自检
# ----------------------------------------------------------------------


class RoundTripTest(ConvertTestBase):
    def test_tc_09_19_roundtrip_passes_with_consistent_factors(self):
        code, envelope = self.run_main({
            'input': {'inline': [10.0, 20.0, 33.3333], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        self.assertEqual(code, 0, envelope)
        self.assertEqual(envelope['data']['converted'][0]['samples'], 3)

    def test_tc_09_19b_inconsistent_factors_are_caught_as_internal(self):
        """把反向因子写成 11.574（应为 1/0.0864=11.574074…）→ 相对误差 ~1e-5 → INTERNAL。"""
        factors = dict(FACTORS)
        factors[('mm/d', 'm^3/s')] = 11.574
        broken = FakeConv(factors)
        code, envelope = self.run_main({
            'input': {'inline': [10.0, 20.0], 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, conv=broken)
        # INTERNAL 属于"执行失败"，退出码 1（输入错误才是 2）
        self.assertEqual(code, 1, envelope)
        self.assertFalse(envelope['ok'])
        error = envelope['error']
        self.assertEqual(error['code'], 'INTERNAL')
        details = error['details']
        self.assertIn('maxRelError', details)
        self.assertGreater(details['maxRelError'], 1e-9)
        self.assertIn('index', details)
        self.assertEqual(details['sourceUnit'], 'm^3/s')
        self.assertEqual(details['targetUnit'], 'mm/d')

    def test_tc_09_19c_roundtrip_ignores_missing_values(self):
        path = self.write_json('q.json', {'q': [10.0, None, 20.0]})
        envelope = self.ok({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        self.assertEqual(envelope['data']['converted'][0]['nMissing'], 1)


# ----------------------------------------------------------------------
# TC-09-20：绝对深度补全
# ----------------------------------------------------------------------


class DepthExpansionTest(ConvertTestBase):
    def test_tc_09_20_daily_depth_expands_to_mm_per_day(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,12\n2020-01-02,24\n')
        self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm'},
            'targetUnit': 'mm/d',
        })
        self.assertEqual(self.conv.calls[0]['source_unit'], 'mm/d', '日步长下 mm 就是 mm/d')
        self.assertEqual(self.conv.calls[0]['target_unit'], 'mm/d')

    def test_tc_09_20b_three_hourly_depth_expands_to_mm_per_3h(self):
        path = self.write_text(
            'q3h.csv',
            'date,q\n2020-01-01 00:00,1\n2020-01-01 03:00,2\n2020-01-01 06:00,3\n',
        )
        self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm'},
            'targetUnit': 'mm/d',
        })
        self.assertEqual(self.conv.calls[0]['source_unit'], 'mm/3h')

    def test_tc_09_20c_no_time_column_cannot_expand(self):
        path = self.write_text('q_notime.csv', 'q\n1\n2\n')
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'mm'},
            'targetUnit': 'mm/d',
        }, 'INVALID_INPUT')
        self.assertIn('timeColumn', json.dumps(error, ensure_ascii=False))

    def test_tc_09_20d_sub_hour_interval_cannot_expand(self):
        path = self.write_text(
            'q30m.csv',
            'date,q\n2020-01-01 00:00,1\n2020-01-01 00:30,2\n',
        )
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm'},
            'targetUnit': 'mm/d',
        }, 'INVALID_INPUT')
        self.assertIn('聚合', json.dumps(error, ensure_ascii=False))

    def test_tc_09_20e_depth_target_expands_with_interval(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        envelope = self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm/d'},
            'targetUnit': 'mm',
        })
        self.assertEqual(self.conv.calls[0]['target_unit'], 'mm/d',
                         '目标 mm 在日步长下等价于 mm/d，从而走同族换算')
        self.assertAlmostEqual(envelope['data']['converted'][0]['max'], 2.0, places=12)

    def test_tc_09_20f_injected_interval_fn_is_used(self):
        def fake_interval(_times):
            return '2d'

        path = self.write_text(
            'q2d.csv',
            'date,q\n2020-01-01,1\n2020-01-03,2\n',
        )
        self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm'},
            'targetUnit': 'mm/d',
        }, interval_fn=fake_interval)
        self.assertEqual(self.conv.calls[0]['source_unit'], 'mm/2d')


# ----------------------------------------------------------------------
# TC-09-21：缺测与产物文件
# ----------------------------------------------------------------------


class OutputFileTest(ConvertTestBase):
    def test_tc_09_21_output_dir_gets_series_csv(self):
        output_dir = os.path.join(self.tmpdir, 'staging')
        os.makedirs(output_dir)
        path = self.write_text('q.csv', 'date,q\n2020-01-01,10\n2020-01-02,20\n')
        envelope = self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, output_dir=output_dir)

        target = os.path.join(output_dir, 'series.csv')
        self.assertTrue(os.path.isfile(target), 'outputDir 存在时必须写 series.csv')
        with open(target, 'r', encoding='utf-8') as handle:
            lines = [line.strip() for line in handle if line.strip() != '']
        self.assertEqual(lines[0], 'time,value')
        self.assertEqual(lines[1].split(',')[0], '2020-01-01')
        self.assertAlmostEqual(float(lines[1].split(',')[1]), 0.864, places=9)
        self.assertEqual(len(lines), 3, '表头 + 2 行数据')

        artifacts = envelope['artifacts']
        self.assertEqual(len(artifacts), 1)
        self.assertEqual(artifacts[0]['name'], 'series.csv')
        self.assertEqual(artifacts[0]['kind'], 'csv')
        self.assertEqual(artifacts[0]['path'], target)
        self.assertGreater(artifacts[0]['bytes'], 0)

    def test_tc_09_21b_nan_is_written_as_nan_text(self):
        output_dir = os.path.join(self.tmpdir, 'staging_nan')
        os.makedirs(output_dir)
        path = self.write_json('q.json', {'date': ['2020-01-01', '2020-01-02'], 'q': [10, None]})
        self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, output_dir=output_dir)
        with open(os.path.join(output_dir, 'series.csv'), 'r', encoding='utf-8') as handle:
            text = handle.read()
        self.assertIn('nan', text, '缺测必须原样保留为 nan，不能悄悄丢掉')

    def test_tc_09_21c_no_output_dir_writes_nothing(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,10\n')
        before = set(os.listdir(self.tmpdir))
        self.ok({
            'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        })
        after = set(os.listdir(self.tmpdir))
        added = after - before
        self.assertTrue(
            all(name.startswith('request-') for name in added),
            '不传 outputDir 时除请求文件外不得写任何文件，实际新增：%r' % (sorted(added),),
        )


# ----------------------------------------------------------------------
# TC-09-22 / TC-09-23：路径边界、编码、字段数、上限
# ----------------------------------------------------------------------


class RobustnessTest(ConvertTestBase):
    def test_tc_09_22_relative_escape_is_rejected(self):
        session = os.path.join(self.tmpdir, 'session')
        outside = os.path.join(self.tmpdir, 'outside')
        os.makedirs(session)
        os.makedirs(outside)
        with open(os.path.join(outside, 'secret.csv'), 'w', encoding='utf-8', newline='') as handle:
            handle.write('q\n1\n2\n')
        error = self.expect_error({
            'input': {'path': '../outside/secret.csv', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
            'workspaceRoot': session,
        }, 'INVALID_INPUT')
        self.assertIn('工作区', error['message'])

    def test_tc_09_22b_gbk_reports_utf8_hint(self):
        path = self.write_bytes('gbk.csv', b'\xc1\xf7\xc1\xbf\n1.0\n2.0\n')
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, 'DATA_PARSING_FAILED')
        self.assertIn('另存为 UTF-8', error['message'])

    def test_tc_09_22c_extra_fields_fail(self):
        path = self.write_text('bad.csv', 'q\n1\n1,234\n3\n')
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, 'DATA_PARSING_FAILED')
        self.assertIn('字段', error['message'])

    def test_tc_09_22d_max_input_bytes(self):
        path = self.write_text('big.csv', 'q\n' + '\n'.join('1.0' for _ in range(100)))
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
            'maxInputBytes': 32,
        }, 'DATA_PARSING_FAILED')
        self.assertIn('maxInputBytes', error['message'])

    def test_tc_09_22e_incompatible_units_from_upstream_become_unit_mismatch(self):
        path = self.write_text('q.csv', 'q\n1\n2\n')
        error = self.expect_error({
            'input': {'path': path, 'column': 'q', 'unit': 'm^3/s'},
            'targetUnit': 'gal/s',
            'area': 1000,
        }, 'UNIT_MISMATCH')
        self.assertIn('gal/s', error['message'])

    def test_tc_09_22f_missing_request_argument(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = convert.main([SCRIPT_PATH], conv_fn=self.conv)
        self.assertEqual(code, 2)
        envelope = json.loads(out.getvalue().strip())
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_09_22g_top_level_imports_no_third_party(self):
        """模块顶层只 import 标准库。

        之前这里直接断言 ``sys.modules``，而那取决于**本进程里先跑过哪些用例**
        —— 真机换算会惰性 import hydroutils，于是这条断言变成了"看谁先跑"的
        假绿/假红。改成新起一个解释器、只 import 本模块再检查。
        """
        probe = (
            'import importlib.util, sys\n'
            'spec = importlib.util.spec_from_file_location("conv_probe", %r)\n'
            'mod = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(mod)\n'
            'leaked = [n for n in ("hydroutils", "pandas", "numpy") if n in sys.modules]\n'
            'print(",".join(leaked))\n'
        ) % SCRIPT_PATH
        done = subprocess.run([sys.executable, '-c', probe], capture_output=True, text=True, check=False)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip(), '', '顶层 import 引入了第三方包：%s' % done.stdout.strip())


# ----------------------------------------------------------------------
# TC-09-23：单位表与别名（直测导出函数）
# ----------------------------------------------------------------------


class UnitTableTest(ConvertTestBase):
    def test_tc_09_23_normalize_unit_aliases(self):
        cases = [
            ('mm/day', 'mm/d'),
            ('MM/D', 'mm/d'),
            ('mm d-1', 'mm/d'),
            ('mm/d-1', 'mm/d'),
            ('mm/hr', 'mm/h'),
            ('mm/3hr', 'mm/3h'),
            ('m3/s', 'm^3/s'),
            ('m^3/s', 'm^3/s'),
            ('m³/s', 'm^3/s'),
            ('cms', 'm^3/s'),
            ('cumecs', 'm^3/s'),
            ('CFS', 'ft^3/s'),
            ('ft3/s', 'ft^3/s'),
            ('lps', 'l/s'),
            ('in/day', 'in/d'),
            ('inches', 'in'),
            ('mm', 'mm'),
        ]
        for raw, expected in cases:
            self.assertEqual(convert.normalize_unit(raw), expected, raw)

        self.assertNotEqual(convert.normalize_unit('mm'), convert.normalize_unit('mm/d'))
        self.assertIsNone(convert.normalize_unit('degC'))
        self.assertIsNone(convert.normalize_unit(''))
        self.assertIsNone(convert.normalize_unit(None))

        self.assertEqual(sorted(convert.SUPPORTED_UNITS), sorted(EXPECTED_UNITS))
        self.assertEqual(convert.unit_kind('m^3/s'), 'volume')
        self.assertEqual(convert.unit_kind('mm/d'), 'depth_rate')
        self.assertEqual(convert.unit_kind('mm/3h'), 'depth_rate')
        self.assertEqual(convert.unit_kind('mm'), 'depth')
        self.assertIsNone(convert.unit_kind('degC'))

    def test_tc_09_23b_area_units(self):
        for raw, expected in [
            ('km^2', 'km^2'), ('km2', 'km^2'), ('km²', 'km^2'),
            ('ha', 'ha'), ('hectare', 'ha'),
            ('m^2', 'm^2'), ('m2', 'm^2'),
            ('mi^2', 'mi^2'), ('ft^2', 'ft^2'), ('acres', 'acre'),
        ]:
            self.assertEqual(convert.normalize_area_unit(raw), expected, raw)
        for raw in ('m3', 'kg', 'mm/d', '', None):
            self.assertIsNone(convert.normalize_area_unit(raw), raw)

    def test_tc_09_23c_expand_depth_unit(self):
        self.assertEqual(convert.expand_depth_unit('mm', 86400), 'mm/d')
        self.assertEqual(convert.expand_depth_unit('mm', 3600), 'mm/h')
        self.assertEqual(convert.expand_depth_unit('mm', 10800), 'mm/3h')
        self.assertEqual(convert.expand_depth_unit('mm', 172800), 'mm/2d')
        self.assertEqual(convert.expand_depth_unit('in', 86400), 'in/d')
        self.assertIsNone(convert.expand_depth_unit('mm', 1800), '30 分钟无法表达成 <N>h/<N>d')
        self.assertIsNone(convert.expand_depth_unit('mm', 0))


# ----------------------------------------------------------------------
# TC-09-25：JS 与 Python 的单位表逐项一致（防双写漂移）
# ----------------------------------------------------------------------


def _parse_pairs(text, quote_pair_re):
    return sorted(set(quote_pair_re.findall(text)))


class StaticTableConsistencyTest(unittest.TestCase):
    def test_tc_09_25_js_and_python_unit_tables_match(self):
        with open(JS_LOGIC_PATH, 'r', encoding='utf-8') as handle:
            js_source = handle.read()
        with open(SCRIPT_PATH, 'r', encoding='utf-8') as handle:
            py_source = handle.read()

        js_aliases = _parse_pairs(
            _extract_block(js_source, 'UNIT_ALIAS_PAIRS'),
            re.compile(r"\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]"),
        )
        py_aliases = _parse_pairs(
            _extract_block(py_source, 'UNIT_ALIAS_PAIRS'),
            re.compile(r"\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)"),
        )
        self.assertTrue(js_aliases, '未从 convert.logic.js 解析出 UNIT_ALIAS_PAIRS')
        self.assertTrue(py_aliases, '未从 convert.py 解析出 UNIT_ALIAS_PAIRS')
        self.assertEqual(js_aliases, py_aliases, 'JS 与 Python 的单位别名表必须逐项一致')

        js_areas = _parse_pairs(
            _extract_block(js_source, 'AREA_UNIT_PAIRS'),
            re.compile(r"\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]"),
        )
        py_areas = _parse_pairs(
            _extract_block(py_source, 'AREA_UNIT_PAIRS'),
            re.compile(r"\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)"),
        )
        self.assertEqual(js_areas, py_areas, 'JS 与 Python 的面积单位表必须逐项一致')

        self.assertEqual(sorted(convert.SUPPORTED_UNITS), sorted(EXPECTED_UNITS))


def _extract_block(source, name):
    """截取 `NAME = [ … ]` 的方括号内容（以行首的 `]` 或 `])` 结束，对格式宽容）。"""
    match = re.search(name + r'\s*=\s*[^\n]*?\[(.*?)\n\s*[\])]', source, re.S)
    if match is None:
        raise AssertionError('无法从源码中解析 %s' % name)
    return match.group(1)


# ----------------------------------------------------------------------
# TC-09-26：同族绝对深度由插件自己算（specs/09 R5 / 边界条款 B19）
# ----------------------------------------------------------------------


class DepthFamilyTest(ConvertTestBase):
    """上游 streamflow_unit_conv 对绝对深度一律 ValueError（连 mm→mm 都抛）。"""

    def test_tc_09_26_depth_scale_table(self):
        self.assertEqual(convert.depth_scale('mm', 'mm'), 1.0)
        self.assertEqual(convert.depth_scale('in', 'in'), 1.0)
        self.assertAlmostEqual(convert.depth_scale('in', 'mm'), 25.4, places=12)
        self.assertAlmostEqual(convert.depth_scale('mm', 'in'), 1.0 / 25.4, places=12)
        self.assertIsNone(convert.depth_scale('mm/d', 'in/d'), '速率不属于绝对深度')
        self.assertIsNone(convert.depth_scale('mm', 'm3/s'), '跨量纲不走本地实现')

    def test_tc_09_26b_identity_does_not_call_upstream(self):
        class ExplodingConv(object):
            def __init__(self):
                self.calls = 0

            def __call__(self, *args, **kwargs):
                self.calls += 1
                raise ValueError('incompatible units: mm and mm')

        conv = ExplodingConv()
        envelope = self.ok(
            {'input': {'inline': [1.0, 2.0], 'unit': 'mm'}, 'targetUnit': 'mm'},
            conv=conv,
        )
        self.assertEqual(conv.calls, 0, 'mm→mm 必须由插件自己算，不得调用上游')
        self.assertEqual(envelope['data']['factor'], 1)
        self.assertEqual(envelope['data']['converted'][0]['inline'], [1.0, 2.0])

    def test_tc_09_26c_depth_swap_does_not_call_upstream(self):
        class ExplodingConv(object):
            def __init__(self):
                self.calls = 0

            def __call__(self, *args, **kwargs):
                self.calls += 1
                raise ValueError('incompatible units')

        conv = ExplodingConv()
        envelope = self.ok(
            {'input': {'inline': [1.0], 'unit': 'in'}, 'targetUnit': 'mm'},
            conv=conv,
        )
        self.assertEqual(conv.calls, 0)
        self.assertAlmostEqual(envelope['data']['converted'][0]['inline'][0], 25.4, places=12)
        self.assertAlmostEqual(envelope['data']['factor'], 25.4, places=12)

    def test_tc_09_26d_unsupported_depth_unit_is_rejected(self):
        # cm/m 不在支持的绝对深度表里：必须明确拒绝，绝不猜因子。
        error = self.expect_error(
            {'input': {'inline': [1.0], 'unit': 'cm'}, 'targetUnit': 'mm'},
            'UNIT_MISMATCH',
        )
        self.assertIn('cm', error['message'])


# ----------------------------------------------------------------------
# TC-09-27：path 指向目录（W10）
# ----------------------------------------------------------------------


class PathKindTest(ConvertTestBase):
    def test_tc_09_27_directory_path_is_rejected_explicitly(self):
        directory = os.path.join(self.tmpdir, 'a-directory.csv')
        os.makedirs(directory, exist_ok=True)
        error = self.expect_error({
            'input': {'path': directory, 'unit': 'm^3/s'},
            'targetUnit': 'mm/d',
            'area': 1000,
        }, 'INVALID_INPUT')
        self.assertIn('目录', error['message'])
        self.assertNotIn('不受支持', error['message'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
