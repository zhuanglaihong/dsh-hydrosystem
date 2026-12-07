#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/inspect_data.py`` 的单元测试 —— specs/06 的 TC-06-15 … TC-06-28。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_inspect.py

硬约束（specs/06 §3.1）：
    - 只用标准库 ``unittest``；不依赖 hydroutils / numpy / pandas，
      因此系统 python3（3.9.6）可直接跑通；
    - 步长探测通过 ``interval_fn`` 注入（缺省走脚本的惰性 hydroutils 探测 + 内置降级）；
    - 被测脚本模块顶层不得 import hydroutils（有单独用例守护）。

测试自己建临时目录（本文件同级），结束即删；脚本不写任何产物文件。
"""

import contextlib
import importlib.util
import io
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'python', 'inspect_data.py')
)


def _load_script_module():
    """按文件路径加载被测脚本，模块名与文件名解耦。"""
    spec = importlib.util.spec_from_file_location('inspect_data_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inspect_data = _load_script_module()

EXPECTED_FORMATS = ['auto', 'csv', 'json', 'npz']

# 固定的 anomaly 词表（specs/06 §2.3），顺序即输出顺序的上半段
TIME_ANOMALY_ORDER = [
    'EMPTY_TIMESTAMP',
    'UNPARSEABLE_TIME_COLUMN',
    'NON_MONOTONIC_TIME',
    'DUPLICATE_TIMESTAMPS',
    'IRREGULAR_INTERVAL',
]
COLUMN_ANOMALY_ORDER = [
    'CONSTANT_COLUMN',
    'ALL_MISSING_COLUMN',
    'UNPARSEABLE_CELLS',
    'SUSPECT_SENTINEL',
    'NEGATIVE_VALUES',
    'EXTREME_VALUES',
]


class InspectTestBase(unittest.TestCase):
    """临时目录 + 跑一次 main 的公共夹具。"""

    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix='inspect-', dir=HERE)
        self._request_seq = 0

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

    def write_request(self, params, artifact_dir=None):
        self._request_seq += 1
        # 默认把临时目录当作会话工作区（R8）：路径边界校验需要一个 root；
        # 需要验证"没有 workspaceRoot"的用例自己构造原始请求。
        payload_params = dict(params)
        payload_params.setdefault('workspaceRoot', self.tmpdir)
        payload = {
            'schemaVersion': 1,
            'operation': 'inspect',
            'params': payload_params,
            'artifactDir': artifact_dir if artifact_dir is not None else self.tmpdir,
        }
        return self.write_json('request-%d.json' % self._request_seq, payload)

    def run_main(self, params, interval_fn=None, request_path=None, argv=None):
        """跑一次 main，返回 (退出码, 信封 dict)；断言 stdout 恰好一行 JSON。"""
        path = request_path if request_path is not None else self.write_request(params)
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            if argv is not None:
                code = inspect_data.main(argv, interval_fn=interval_fn)
            else:
                code = inspect_data.main([SCRIPT_PATH, path], interval_fn=interval_fn)
        text = out.getvalue().strip()
        self.assertEqual(len(text.splitlines()), 1, 'stdout 必须恰好一行 JSON，实际：%r' % text)
        return code, json.loads(text)

    # ------------------------------------------------------------------
    # 便利断言
    # ------------------------------------------------------------------

    def ok(self, params, **kwargs):
        """要求成功，返回 data。"""
        code, envelope = self.run_main(params, **kwargs)
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope['ok'])
        self.assertEqual(envelope['artifacts'], [])
        return envelope['data']

    def expect_error(self, params, expected_code, **kwargs):
        """要求失败，返回 error。"""
        code, envelope = self.run_main(params, **kwargs)
        self.assertEqual(code, 2, envelope)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], expected_code, envelope['error'])
        return envelope['error']

    def column(self, data, name):
        for item in data['columns']:
            if item['name'] == name:
                return item
        raise AssertionError('列 %r 不存在；实际列：%r' % (name, [c['name'] for c in data['columns']]))

    def codes(self, data):
        return [item['code'] for item in data['anomalies']]


# ----------------------------------------------------------------------
# TC-06-15：时间轴基本画像（步长 / timeRange / rows / 无时间列）
# ----------------------------------------------------------------------


class TimeAxisTest(InspectTestBase):
    def test_tc_06_15_daily_csv_reports_rows_interval_and_time_range(self):
        path = self.write_text(
            'daily.csv',
            'date,q\n2020-01-01,1.5\n2020-01-02,2.5\n2020-01-03,3.5\n2020-01-04,4.5\n',
        )
        data = self.ok({'input': {'path': path}})

        self.assertEqual(data['rows'], 4)
        self.assertEqual(data['interval'], '1d')
        self.assertEqual(data['timeRange'], {'start': '2020-01-01', 'end': '2020-01-04'})
        self.assertEqual([c['name'] for c in data['columns']], ['date', 'q'])
        self.assertEqual(data['columns'][0]['type'], 'time')
        self.assertEqual(data['columns'][1]['type'], 'number')

    def test_tc_06_15b_three_hourly_csv(self):
        path = self.write_text(
            'hourly.csv',
            'time,q\n2020-01-01 00:00,1\n2020-01-01 03:00,2\n2020-01-01 06:00,3\n2020-01-01 09:00,4\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['interval'], '3h')
        self.assertEqual(data['timeRange']['start'], '2020-01-01 00:00')

    def test_tc_06_15c_sub_hourly_uses_minutes(self):
        path = self.write_text(
            'minute.csv',
            'time,q\n2020-01-01 00:00:00,1\n2020-01-01 00:30:00,2\n2020-01-01 01:00:00,3\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['interval'], '30m', '半小时步长必须报 30m，不能被四舍五入成 0h')

    def test_tc_06_15d_no_time_column_yields_nulls_and_warning(self):
        path = self.write_text('no_time.csv', 'q\n1\n2\n3\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['rows'], 3)
        self.assertIsNone(data['timeRange'])
        self.assertIsNone(data['interval'])
        self.assertTrue(
            any('时间列' in line for line in data['warnings']),
            '没有时间列时必须写 warning 说明跳过时间轴体检：%r' % (data['warnings'],),
        )
        self.assertEqual(data['columns'][0]['type'], 'number')

    def test_tc_06_15e_explicit_time_column_and_value_columns(self):
        path = self.write_text(
            'two_cols.csv',
            'when,obs,sim\n2020-01-01,1,1.1\n2020-01-02,2,2.1\n2020-01-03,3,3.1\n',
        )
        data = self.ok({
            'input': {'path': path},
            'timeColumn': 'when',
            'valueColumns': ['sim'],
        })
        self.assertEqual(data['interval'], '1d')
        self.assertEqual(data['columns'][0]['name'], 'when')
        # valueColumns 只影响数值列判定，不影响列清单
        self.assertEqual([c['name'] for c in data['columns']], ['when', 'obs', 'sim'])
        self.assertEqual(data['columns'][2]['type'], 'number')

    def test_tc_06_15f_single_row_has_no_interval(self):
        path = self.write_text('one_row.csv', 'date,q\n2020-01-01,1\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['rows'], 1)
        self.assertIsNone(data['interval'], '只有 1 行时无法确定步长')
        self.assertEqual(data['timeRange'], {'start': '2020-01-01', 'end': '2020-01-01'})


# ----------------------------------------------------------------------
# TC-06-16：时间轴的四个异常，且顺序固定
# ----------------------------------------------------------------------


class TimeAnomalyTest(InspectTestBase):
    def test_tc_06_16_duplicate_timestamps(self):
        path = self.write_text(
            'dup.csv',
            'date,q\n2020-01-01,1\n2020-01-01,2\n2020-01-02,3\n2020-01-03,4\n',
        )
        data = self.ok({'input': {'path': path}})
        codes = self.codes(data)
        self.assertIn('DUPLICATE_TIMESTAMPS', codes)
        anomaly = data['anomalies'][codes.index('DUPLICATE_TIMESTAMPS')]
        self.assertEqual(anomaly['count'], 1, '同一天出现 2 次 → 多出 1 条')
        self.assertIn('2020-01-01', anomaly['examples'])

    def test_tc_06_16b_non_monotonic_time(self):
        path = self.write_text(
            'backwards.csv',
            'date,q\n2020-01-03,1\n2020-01-02,2\n2020-01-04,3\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertIn('NON_MONOTONIC_TIME', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('NON_MONOTONIC_TIME')]
        self.assertEqual(anomaly['count'], 1)
        self.assertEqual(data['timeRange'], {'start': '2020-01-02', 'end': '2020-01-04'},
                         'timeRange 取解析后的最小/最大值所在行')

    def test_tc_06_16c_empty_timestamp(self):
        path = self.write_text(
            'empty_time.csv',
            'date,q\n2020-01-01,1\n,2\n2020-01-03,3\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertIn('EMPTY_TIMESTAMP', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('EMPTY_TIMESTAMP')]
        self.assertEqual(anomaly['count'], 1)

    def test_tc_06_16d_irregular_interval(self):
        path = self.write_text(
            'irregular.csv',
            'date,q\n2020-01-01,1\n2020-01-02,2\n2020-01-03,3\n2020-01-07,4\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['interval'], '1d')
        self.assertIn('IRREGULAR_INTERVAL', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('IRREGULAR_INTERVAL')]
        self.assertEqual(anomaly['count'], 1, '只有 03→07 这一个 4d 间隔偏离众数 1d')

    def test_tc_06_16e_anomaly_order_is_fixed(self):
        """时间类异常必须按词表顺序出现，且排在列类异常之前。"""
        path = self.write_text(
            'messy.csv',
            'date,q\n2020-01-03,1\n2020-01-02,-2\n,3\n2020-01-02,4\n2020-01-09,5\n',
        )
        data = self.ok({'input': {'path': path}})
        codes = self.codes(data)
        time_codes = [code for code in codes if code in TIME_ANOMALY_ORDER]
        self.assertEqual(time_codes, sorted(time_codes, key=TIME_ANOMALY_ORDER.index),
                         '时间类异常顺序错：%r' % (codes,))
        # 列类异常（负值）必须排在全部时间类之后
        if 'NEGATIVE_VALUES' in codes:
            first_column = min(codes.index(code) for code in codes if code in COLUMN_ANOMALY_ORDER)
            last_time = max(codes.index(code) for code in codes if code in TIME_ANOMALY_ORDER)
            self.assertLess(last_time, first_column, '%r' % (codes,))


# ----------------------------------------------------------------------
# TC-06-17：列画像（类型 / missingPct / min / max / 常量 / 全缺测）
# ----------------------------------------------------------------------


class ColumnProfileTest(InspectTestBase):
    def test_tc_06_17_column_types_missing_and_stats(self):
        path = self.write_text(
            'profile.csv',
            'date,ok,const,empty,text\n'
            '2020-01-01,1.5,7,,a\n'
            '2020-01-02,2.5,7,,b\n'
            '2020-01-03,,7,,a\n'
            '2020-01-04,4.5,7,,b\n',
        )
        data = self.ok({'input': {'path': path}})

        self.assertEqual(data['rows'], 4)
        ok = self.column(data, 'ok')
        self.assertEqual(ok['type'], 'number')
        self.assertEqual(ok['missingPct'], 25.0, '4 行里 1 行空 → 25%%')
        self.assertEqual(ok['min'], 1.5)
        self.assertEqual(ok['max'], 4.5)

        const = self.column(data, 'const')
        self.assertEqual(const['missingPct'], 0)
        self.assertEqual(const['min'], 7)
        self.assertEqual(const['max'], 7)

        empty = self.column(data, 'empty')
        self.assertEqual(empty['missingPct'], 100.0)

        text = self.column(data, 'text')
        self.assertEqual(text['type'], 'string')
        self.assertNotIn('min', text, '非数值列不下发 min（给 null/0 都会被读成"最小值是 0"）')
        self.assertNotIn('max', text, '非数值列不下发 max')

        date = self.column(data, 'date')
        self.assertEqual(date['type'], 'time')
        self.assertNotIn('min', date, '时间列不下发 min')
        self.assertNotIn('max', date, '时间列不下发 max')

        codes = self.codes(data)
        self.assertIn('CONSTANT_COLUMN', codes)
        self.assertIn('ALL_MISSING_COLUMN', codes)
        constant = data['anomalies'][codes.index('CONSTANT_COLUMN')]
        self.assertEqual(constant['column'], 'const')
        all_missing = data['anomalies'][codes.index('ALL_MISSING_COLUMN')]
        self.assertEqual(all_missing['column'], 'empty')
        # 文本列不参与常量/全缺测判定
        self.assertNotEqual(constant['column'], 'text')

    def test_tc_06_17b_missing_pct_is_rounded_to_two_decimals(self):
        rows = ['date,q']
        for index in range(3):
            rows.append('2020-01-0%d,%s' % (index + 1, '' if index == 0 else '1'))
        path = self.write_text('rounded.csv', '\n'.join(rows) + '\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(self.column(data, 'q')['missingPct'], 33.33)

    def test_tc_06_17c_unit_is_echoed_on_numeric_columns(self):
        path = self.write_text('unit.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        data = self.ok({'input': {'path': path}, 'unit': 'mm/d'})
        column = self.column(data, 'q')
        self.assertEqual(column['unit'], 'mm/d')
        self.assertNotIn('unit', data['columns'][0], '时间列不挂单位')


# ----------------------------------------------------------------------
# TC-06-18：负值与极端值
# ----------------------------------------------------------------------


class ObjectIdColumnTest(InspectTestBase):
    """对象 id 列必须按文本读（真机事故 2026-12-03）。"""

    def test_basin_id_keeps_leading_zeros_and_is_not_constant_anomaly(self):
        # hydro_series 落下的 series 产物长这样：单流域、basin 列每行相同。
        # 按数字读会变成 1052500（丢前导零）并误报 CONSTANT_COLUMN。
        path = self.write_text(
            'series.csv',
            'basin,time,streamflow\n'
            '01052500,2020-01-01,1.5\n'
            '01052500,2020-01-02,2.5\n'
            '01052500,2020-01-03,3.5\n',
        )
        data = self.ok({'input': {'path': path}})
        basin = self.column(data, 'basin')
        self.assertEqual(basin['type'], 'string', '对象 id 列不能被当成数字')
        self.assertNotIn('min', basin)
        self.assertNotIn('max', basin)
        self.assertNotIn(
            'CONSTANT_COLUMN',
            self.codes(data),
            '单流域序列的 basin 列恒等是正常的，不该报常数列异常',
        )
        flow = self.column(data, 'streamflow')
        self.assertEqual(flow['type'], 'number')
        self.assertEqual(flow['max'], 3.5)

    def test_station_and_stcd_are_also_object_ids(self):
        path = self.write_text(
            'station.csv',
            'STCD,time,value\n'
            '00123,2020-01-01,1\n'
            '00123,2020-01-02,2\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(self.column(data, 'STCD')['type'], 'string')
        self.assertNotIn('CONSTANT_COLUMN', self.codes(data))


class OutlierTest(InspectTestBase):
    def test_tc_06_18_negative_values(self):
        path = self.write_text(
            'negative.csv',
            'date,q\n2020-01-01,-1.5\n2020-01-02,2\n2020-01-03,-3\n',
        )
        data = self.ok({'input': {'path': path}})
        codes = self.codes(data)
        self.assertIn('NEGATIVE_VALUES', codes)
        anomaly = data['anomalies'][codes.index('NEGATIVE_VALUES')]
        self.assertEqual(anomaly['column'], 'q')
        self.assertEqual(anomaly['count'], 2)
        self.assertEqual(len(anomaly['examples']), 2)

    def test_tc_06_18b_extreme_values_with_enough_samples(self):
        rows = ['date,q']
        for index in range(1000):
            value = 1.0
            if index == 999:
                value = 5000.0
            rows.append('2020-01-01,%r' % value)
        path = self.write_text('extreme.csv', '\n'.join(rows) + '\n')
        data = self.ok({'input': {'path': path}})
        codes = self.codes(data)
        self.assertIn('EXTREME_VALUES', codes)
        anomaly = data['anomalies'][codes.index('EXTREME_VALUES')]
        self.assertEqual(anomaly['column'], 'q')
        self.assertEqual(anomaly['count'], 1, 'p99.9 = 1.0，超出它的只有那个 5000')
        self.assertIn('5000', anomaly['examples'][0])

    def test_tc_06_18c_few_samples_skips_extreme_check_with_warning(self):
        path = self.write_text(
            'small.csv',
            'date,q\n2020-01-01,1\n2020-01-02,2\n2020-01-03,99999\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertNotIn('EXTREME_VALUES', self.codes(data))
        self.assertTrue(
            any('极端值' in line for line in data['warnings']),
            '样本不足跳过极端值检测时必须写 warning：%r' % (data['warnings'],),
        )

    def test_tc_06_18d_constant_column_skips_extreme_check(self):
        rows = ['date,q'] + ['2020-01-01,5'] * 1000
        path = self.write_text('constant_big.csv', '\n'.join(rows) + '\n')
        data = self.ok({'input': {'path': path}})
        self.assertIn('CONSTANT_COLUMN', self.codes(data))
        self.assertNotIn('EXTREME_VALUES', self.codes(data))
        self.assertTrue(
            any('重合' in line for line in data['warnings']),
            '常数列跳过极端值的原因必须是"分位点与极值重合"，不能说成"样本太少"：%r'
            % (data['warnings'],),
        )


# ----------------------------------------------------------------------
# TC-06-19 / TC-06-20：缺测口径、行×字段一致性
# ----------------------------------------------------------------------


class RaggedAndMissingTest(InspectTestBase):
    def test_tc_06_19_non_finite_values_count_as_missing(self):
        path = self.write_text('inf.csv', 'date,q\n2020-01-01,1e999\n2020-01-02,2\n2020-01-03,inf\n2020-01-04,4\n')
        data = self.ok({'input': {'path': path}})
        column = self.column(data, 'q')
        self.assertEqual(column['missingPct'], 50.0, '1e999 与 inf 都必须算缺测')
        self.assertEqual(column['min'], 2.0, 'min/max 只看有限值')
        self.assertEqual(column['max'], 4.0)

    def test_tc_06_19b_short_rows_are_ragged_but_not_fatal(self):
        path = self.write_text(
            'ragged.csv',
            'date,q,sim\n2020-01-01,1,1\n2020-01-02,2\n2020-01-03,3,3\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['rows'], 3, '行数按数据行计，不因缺字段减少')
        self.assertIn('RAGGED_ROWS', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('RAGGED_ROWS')]
        self.assertEqual(anomaly['count'], 1)
        self.assertEqual(self.column(data, 'sim')['missingPct'], 33.33)

    def test_tc_06_20_extra_fields_fail_with_actionable_message(self):
        # 加引号的千分位合法；超表头的是没加引号的情况
        quoted = self.write_text(
            'thousands_ok.csv',
            'date,q\n2020-01-01,1\n2020-01-02,"1,234"\n2020-01-03,3\n',
        )
        ok_data = self.ok({'input': {'path': quoted}})
        self.assertEqual(ok_data['rows'], 3)

        path = self.write_text(
            'thousands_bad.csv',
            'date,q\n2020-01-01,1\n2020-01-02,1,234\n2020-01-03,3\n',
        )
        error = self.expect_error({'input': {'path': path}}, 'DATA_PARSING_FAILED')
        message = error['message']
        self.assertTrue(
            '千分位' in message or '引号' in message or '字段' in message,
            'message 必须解释字段数超表头的常见原因：%s' % message,
        )
        self.assertIn('2', message, '必须点名出问题的数据行号')


# ----------------------------------------------------------------------
# TC-06-21 / TC-06-22：编码与路径边界
# ----------------------------------------------------------------------


class EncodingAndPathTest(InspectTestBase):
    def test_tc_06_21_gbk_reports_utf8_hint(self):
        path = self.write_bytes(
            'gbk.csv',
            b'\xc8\xd5\xc6\xda,\xc1\xf7\xc1\xbf\n2020-01-01,1.0\n2020-01-02,2.0\n',
        )
        error = self.expect_error({'input': {'path': path}}, 'DATA_PARSING_FAILED')
        self.assertIn('另存为 UTF-8', error['message'])

    def test_tc_06_21b_bom_is_tolerated(self):
        path = self.write_bytes('bom.csv', b'\xef\xbb\xbfdate,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['columns'][0]['name'], 'date', 'BOM 不得留在首列列名里')

    def test_tc_06_22_relative_escape_is_rejected(self):
        session = os.path.join(self.tmpdir, 'session')
        outside = os.path.join(self.tmpdir, 'outside')
        os.makedirs(session)
        os.makedirs(outside)
        with open(os.path.join(outside, 'secret.csv'), 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,9\n')
        error = self.expect_error(
            {'input': {'path': '../outside/secret.csv'}, 'workspaceRoot': session},
            'INVALID_INPUT',
        )
        self.assertIn('工作区', error['message'])
        self.assertIn('allowDataOutsideWorkspace', json.dumps(error, ensure_ascii=False))

    def test_tc_06_22b_missing_workspace_root_is_rejected(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n')
        request = self.write_json('request-rootless.json', {
            'schemaVersion': 1,
            'operation': 'inspect',
            'params': {'input': {'path': path}},
            'artifactDir': self.tmpdir,
        })
        error = self.expect_error({}, 'INVALID_INPUT', request_path=request)
        self.assertIn('workspaceRoot', error['message'])

    def test_tc_06_22c_allow_outside_flag_permits_absolute_path(self):
        path = self.write_text('outside.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        session = os.path.join(self.tmpdir, 'session')
        os.makedirs(session)
        data = self.ok({
            'input': {'path': path},
            'workspaceRoot': session,
            'allowDataOutsideWorkspace': True,
        })
        self.assertEqual(data['rows'], 2)

    def test_tc_06_22d_relative_path_resolves_against_workspace_root(self):
        session = os.path.join(self.tmpdir, 'session2')
        os.makedirs(session)
        with open(os.path.join(session, 'q.csv'), 'w', encoding='utf-8', newline='') as handle:
            handle.write('date,q\n2020-01-01,1\n2020-01-02,2\n')
        data = self.ok({'input': {'path': 'q.csv'}, 'workspaceRoot': session})
        self.assertEqual(data['rows'], 2)

    def test_tc_06_22e_max_input_bytes_blocks_large_file(self):
        path = self.write_text('big.csv', 'date,q\n' + '\n'.join('2020-01-01,1' for _ in range(200)))
        error = self.expect_error(
            {'input': {'path': path}, 'workspaceRoot': self.tmpdir, 'maxInputBytes': 32},
            'DATA_PARSING_FAILED',
        )
        self.assertIn('maxInputBytes', error['message'])
        self.assertIn('maxInputBytes', json.dumps(error['details'], ensure_ascii=False))


# ----------------------------------------------------------------------
# TC-06-23：JSON 形态
# ----------------------------------------------------------------------


class JsonShapeTest(InspectTestBase):
    def test_tc_06_23_column_length_mismatch(self):
        path = self.write_json('mismatch.json', {
            'date': ['2020-01-01', '2020-01-02', '2020-01-03'],
            'q': [1.0, 2.0],
        })
        data = self.ok({'input': {'path': path}})
        self.assertIn('COLUMN_LENGTH_MISMATCH', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('COLUMN_LENGTH_MISMATCH')]
        self.assertEqual(anomaly['count'], 1, '短了 1 行')
        self.assertIn('q', anomaly['columnNames'])
        self.assertEqual(self.column(data, 'q')['missingPct'], 33.33, '缺的行按缺测计')

    def test_tc_06_23b_plain_array_is_a_single_number_column(self):
        path = self.write_json('plain.json', [1.0, 2.0, None, 4.0])
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['rows'], 4)
        self.assertEqual(len(data['columns']), 1)
        self.assertEqual(data['columns'][0]['type'], 'number')
        self.assertEqual(data['columns'][0]['missingPct'], 25.0)
        self.assertIsNone(data['timeRange'])

    def test_tc_06_23c_array_of_objects_requires_column(self):
        path = self.write_json('records.json', [
            {'date': '2020-01-01', 'q': 1},
            {'date': '2020-01-02', 'q': 2},
        ])
        error = self.expect_error({'input': {'path': path}}, 'INVALID_INPUT')
        self.assertIn('column', error['message'])

        data = self.ok({'input': {'path': path, 'column': 'q'}})
        self.assertEqual(data['rows'], 2)
        self.assertIn('q', [column['name'] for column in data['columns']],
                      '记录数组会按第一项的键展开成多列')

    def test_tc_06_23d_json_format_overrides_extension(self):
        path = self.write_json('data.txt', {'date': ['2020-01-01', '2020-01-02'], 'q': [1, 2]})
        data = self.ok({'input': {'path': path}, 'format': 'json'})
        self.assertEqual(data['rows'], 2)
        self.assertEqual(data['interval'], '1d')


# ----------------------------------------------------------------------
# TC-06-24：步长探测的来源与降级
# ----------------------------------------------------------------------


class IntervalDetectionTest(InspectTestBase):
    def _csv(self):
        return self.write_text(
            'daily.csv',
            'date,q\n2020-01-01,1\n2020-01-02,2\n2020-01-03,3\n',
        )

    def test_tc_06_24_uses_upstream_when_available(self):
        seen = {}

        def fake_interval(times):
            seen['times'] = list(times)
            return '1d'

        data = self.ok({'input': {'path': self._csv()}}, interval_fn=fake_interval)
        self.assertEqual(data['interval'], '1d')
        self.assertEqual(seen['times'], ['2020-01-01', '2020-01-02', '2020-01-03'])
        self.assertFalse(
            any('内置' in line for line in data['warnings']),
            '上游可用时不得写"降级"警告：%r' % (data['warnings'],),
        )

    def test_tc_06_24b_upstream_failure_falls_back_with_warning(self):
        def broken(_times):
            raise ValueError('boom')

        data = self.ok({'input': {'path': self._csv()}}, interval_fn=broken)
        self.assertEqual(data['interval'], '1d', '上游失败时必须用内置实现')
        self.assertTrue(any('内置' in line for line in data['warnings']), data['warnings'])

    def test_tc_06_24c_upstream_zero_interval_falls_back(self):
        def zero(_times):
            return '0h'

        data = self.ok({'input': {'path': self._csv()}}, interval_fn=zero)
        self.assertEqual(data['interval'], '1d', '"0h" 是非法的上游返回值，必须降级')
        self.assertTrue(any('内置' in line for line in data['warnings']), data['warnings'])

    def test_tc_06_24d_detect_interval_is_exposed_for_direct_testing(self):
        result = inspect_data.detect_interval(['2020-01-01', '2020-01-02', '2020-01-03'])
        self.assertEqual(result['interval'], '1d')
        self.assertEqual(result['seconds'], 86400)
        # 有 hydroutils 的解释器会走 upstream，系统 python3.9 走 builtin —— 两种都对
        self.assertIn(result['source'], ('builtin', 'upstream'))
        self.assertEqual(result['irregular'], 0)

        hourly = inspect_data.detect_interval(['2020-01-01 00:00', '2020-01-01 03:00'])
        self.assertEqual(hourly['interval'], '3h')
        self.assertIsNone(inspect_data.detect_interval(['2020-01-01']))
        self.assertIsNone(inspect_data.detect_interval([]))

    def test_tc_06_24e_unparsable_timestamps_are_disclosed(self):
        path = self.write_text(
            'bad_time.csv',
            'date,q\n2020-01-01,1\nnot-a-date,2\n2020-01-03,3\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['interval'], '2d', '只有两个可解析时间 → 差 2 天')
        self.assertTrue(
            any('无法解析' in line for line in data['warnings']) or
            any('解析' in line for line in data['warnings']),
            '不可解析的时间必须披露：%r' % (data['warnings'],),
        )


# ----------------------------------------------------------------------
# TC-06-25：分隔符
# ----------------------------------------------------------------------


class DelimiterTest(InspectTestBase):
    def test_tc_06_25_semicolon_and_tab(self):
        semi = self.write_text('semi.csv', 'date;q\n2020-01-01;1\n2020-01-02;2\n')
        data = self.ok({'input': {'path': semi}, 'delimiter': ';'})
        self.assertEqual([c['name'] for c in data['columns']], ['date', 'q'])

        tabbed = self.write_text('tab.csv', 'date\tq\n2020-01-01\t1\n2020-01-02\t2\n')
        data = self.ok({'input': {'path': tabbed}, 'delimiter': '\\t'})
        self.assertEqual([c['name'] for c in data['columns']], ['date', 'q'])

    def test_tc_06_25b_delimiter_is_auto_detected(self):
        semi = self.write_text('auto_semi.csv', 'date;q\n2020-01-01;1\n2020-01-02;2\n')
        data = self.ok({'input': {'path': semi}})
        self.assertEqual(len(data['columns']), 2, '表头里只有一个分号族分隔符时必须自动选中它')

    def test_tc_06_25c_multi_char_delimiter_is_rejected(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n')
        error = self.expect_error({'input': {'path': path}, 'delimiter': ';;'}, 'INVALID_INPUT')
        self.assertIn('delimiter', json.dumps(error, ensure_ascii=False))


# ----------------------------------------------------------------------
# TC-06-26：inline 与未知列
# ----------------------------------------------------------------------


class InlineAndColumnsTest(InspectTestBase):
    def test_tc_06_26_inline_is_a_single_number_column(self):
        data = self.ok({'input': {'inline': [1.0, 2.0, None, 4.0]}})
        self.assertEqual(data['rows'], 4)
        self.assertEqual(len(data['columns']), 1)
        self.assertEqual(data['columns'][0]['type'], 'number')
        self.assertEqual(data['columns'][0]['missingPct'], 25.0)
        self.assertIsNone(data['timeRange'])
        self.assertIsNone(data['interval'])

    def test_tc_06_26b_unknown_value_column_lists_available(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        error = self.expect_error({'input': {'path': path}, 'valueColumns': ['sim']}, 'INVALID_INPUT')
        self.assertIn('sim', error['message'])
        self.assertEqual(error['details']['available'], ['date', 'q'])

    def test_tc_06_26c_unknown_time_column_lists_available(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        error = self.expect_error({'input': {'path': path}, 'timeColumn': 'when'}, 'INVALID_INPUT')
        self.assertIn('when', error['message'])
        self.assertEqual(error['details']['available'], ['date', 'q'])


# ----------------------------------------------------------------------
# TC-06-31：边界条款（脏 token / 非数值 valueColumns / 重复列名）
# ----------------------------------------------------------------------


class BoundaryContractTest(InspectTestBase):
    """specs/06 §4 边界条款：脏 cell 不得让整列失去数值语义。"""

    def test_tc_06_31_dirty_cell_keeps_numeric_column(self):
        path = self.write_text(
            'dirty.csv',
            'date,q\n2020-01-01,1\n2020-01-02,n/a\n2020-01-03,3\n2020-01-04,\n',
        )
        data = self.ok({'input': {'path': path}})
        column = self.column(data, 'q')
        self.assertEqual(column['type'], 'number', '4 行里只有 1 个脏 token，仍应保留数值列')
        self.assertEqual(column['min'], 1)
        self.assertEqual(column['max'], 3)
        self.assertEqual(column['missingPct'], 50.0, '脏 token 与空值都算缺测：2/4')

        codes = self.codes(data)
        self.assertIn('UNPARSEABLE_CELLS', codes)
        anomaly = data['anomalies'][codes.index('UNPARSEABLE_CELLS')]
        self.assertEqual(anomaly['column'], 'q')
        self.assertEqual(anomaly['count'], 1)
        self.assertEqual(anomaly['examples'], ['n/a'])
        joined = '\n'.join(data['warnings'])
        self.assertIn("'q'", joined, 'warnings 必须点名列名：%r' % (data['warnings'],))
        self.assertIn('n/a', joined, 'warnings 必须给出示例值：%r' % (data['warnings'],))

    def test_tc_06_31f_min_max_only_for_numeric_columns(self):
        path = self.write_text(
            'minmax.csv',
            'date,q,note\n2020-01-01,1,a\n2020-01-02,2,b\n2020-01-03,3,c\n',
        )
        data = self.ok({'input': {'path': path}})
        for name in ('date', 'note'):
            column = self.column(data, name)
            self.assertNotIn('min', column, '%s 不应有 min' % name)
            self.assertNotIn('max', column, '%s 不应有 max' % name)
        q = self.column(data, 'q')
        self.assertEqual(q['min'], 1)
        self.assertEqual(q['max'], 3)

    def test_tc_06_31b_mostly_dirty_column_is_still_string(self):
        path = self.write_text('text.csv', 'date,k\n2020-01-01,a\n2020-01-02,b\n2020-01-03,1\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(self.column(data, 'k')['type'], 'string', '多数不可解析时仍按文本列处理')
        self.assertNotIn('UNPARSEABLE_CELLS', self.codes(data))

    def test_tc_06_31c_value_columns_must_be_numeric(self):
        path = self.write_text('vc.csv', 'date,name,q\n2020-01-01,a,1\n2020-01-02,b,2\n')
        error = self.expect_error({'input': {'path': path}, 'valueColumns': ['name']}, 'INVALID_INPUT')
        self.assertEqual(error['details']['field'], 'valueColumns')
        self.assertEqual(error['details']['offending'][0]['column'], 'name')
        self.assertEqual(error['details']['offending'][0]['type'], 'string')
        self.assertIn('q', error['details']['available'])

    def test_tc_06_31d_value_columns_time_column_is_rejected(self):
        path = self.write_text('vc2.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        error = self.expect_error({'input': {'path': path}, 'valueColumns': ['date']}, 'INVALID_INPUT')
        self.assertEqual(error['details']['offending'][0]['type'], 'time')

    def test_tc_06_31e_duplicate_columns_are_rejected(self):
        path = self.write_text('dup.csv', 'date,q,q\n2020-01-01,1,2\n2020-01-02,3,4\n')
        error = self.expect_error({'input': {'path': path}}, 'INVALID_INPUT')
        self.assertEqual(error['details']['duplicates'], ['q'])
        self.assertEqual(error['details']['columns'], ['date', 'q', 'q'])


# ----------------------------------------------------------------------
# TC-06-27：不落产物 / stdout 干净 / 顶层无第三方 import
# ----------------------------------------------------------------------


class NoSideEffectTest(InspectTestBase):
    def test_tc_06_27_no_files_are_written(self):
        path = self.write_text('q.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        artifacts_dir = os.path.join(self.tmpdir, 'artifacts')
        os.makedirs(artifacts_dir)
        self.ok({'input': {'path': path}}, request_path=self.write_request(
            {'input': {'path': path}, 'workspaceRoot': self.tmpdir},
            artifact_dir=artifacts_dir,
        ))
        self.assertEqual(os.listdir(artifacts_dir), [], 'inspect 不得写任何产物文件')

    def test_tc_06_27b_script_top_level_imports_no_third_party(self):
        """模块顶层只 import 标准库。

        改成新起解释器单独 import 本模块再检查：原先直接断言 ``sys.modules``，
        结果取决于本进程里先跑过哪些用例（真机体检会惰性 import pandas），
        既可能是假绿也可能是假红。
        """
        probe = (
            'import importlib.util, sys\n'
            'spec = importlib.util.spec_from_file_location("inspect_probe", %r)\n'
            'mod = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(mod)\n'
            'leaked = [n for n in ("hydroutils", "pandas", "numpy") if n in sys.modules]\n'
            'print(",".join(leaked))\n'
        ) % SCRIPT_PATH
        done = subprocess.run([sys.executable, '-c', probe], capture_output=True, text=True, check=False)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip(), '', '顶层 import 引入了第三方包：%s' % done.stdout.strip())

    def test_tc_06_27c_missing_request_argument(self):
        error = self.expect_error({}, 'INVALID_INPUT', argv=[SCRIPT_PATH])
        self.assertEqual(error['code'], 'INVALID_INPUT')

    def test_tc_06_27d_bad_json_request(self):
        path = self.write_text('broken.json', '{not json')
        code, envelope = self.run_main({}, request_path=path)
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_06_27e_supported_formats_are_exposed(self):
        self.assertEqual(list(inspect_data.SUPPORTED_FORMATS), EXPECTED_FORMATS)
        self.assertEqual(
            list(inspect_data.ANOMALY_ORDER),
            TIME_ANOMALY_ORDER + COLUMN_ANOMALY_ORDER + ['RAGGED_ROWS', 'COLUMN_LENGTH_MISMATCH'],
        )


# ----------------------------------------------------------------------
# TC-06-33 … 37：嘈杂/退化输入（D3 / D4 / W1 / W2 / W4 / W5 / W10）
# ----------------------------------------------------------------------


class NoisyInputTest(InspectTestBase):
    """用户实测的 P1/P2 缺陷回归。"""

    def test_tc_06_33_header_only_does_not_fabricate_zero_stats(self):
        path = self.write_text('header.csv', 'date,flow\n')
        data = self.ok({'input': {'path': path}})
        self.assertEqual(data['rows'], 0)
        flow = self.column(data, 'flow')
        # 允许 null 或缺键，但绝不能是 0（0 会被读成"零流量站点"）
        self.assertIn(flow.get('min'), (None,), 'min 不得被伪造成 0：%r' % (flow,))
        self.assertIn(flow.get('max'), (None,), 'max 不得被伪造成 0：%r' % (flow,))
        joined = '\n'.join(data['warnings'])
        self.assertIn('表头', joined, '只有表头必须显式 warning：%r' % (data['warnings'],))
        self.assertIn('ALL_MISSING_COLUMN', self.codes(data))

    def test_tc_06_33b_all_empty_numeric_column_warns(self):
        path = self.write_text(
            'empty-col.csv',
            'date,q\n2020-01-01,\n2020-01-02,\n2020-01-03,\n',
        )
        data = self.ok({'input': {'path': path}})
        q = self.column(data, 'q')
        self.assertIsNone(q.get('min'))
        self.assertIsNone(q.get('max'))
        self.assertIn('ALL_MISSING_COLUMN', self.codes(data))
        self.assertTrue(
            any('没有任何可解析数值' in line for line in data['warnings']),
            '整列无数值必须说明原因：%r' % (data['warnings'],),
        )

    def test_tc_06_33c_columns_are_truncated_with_explicit_flags(self):
        header = 'date,' + ','.join('c%d' % index for index in range(8))
        rows = ['2020-01-01,' + ','.join(str(index) for index in range(8))]
        path = self.write_text('wide-small.csv', header + '\n' + '\n'.join(rows) + '\n')
        data = self.ok({'input': {'path': path}, 'maxColumns': 3})
        self.assertEqual(len(data['columns']), 3, '只返回前 maxColumns 列')
        self.assertEqual(data['columnsTotal'], 9, '必须给真实列数')
        self.assertTrue(data['columnsTruncated'])
        self.assertEqual([c['name'] for c in data['columns']], ['date', 'c0', 'c1'])

    def test_tc_06_33d_warnings_are_aggregated_by_code(self):
        # 3 列都只有 2 个有限值：旧实现每列一条"样本不足"warning。
        rows = ['date,a,b,c']
        for index in range(2):
            rows.append('2020-01-0%d,1,2,3' % (index + 1))
        path = self.write_text('aggregate.csv', '\n'.join(rows) + '\n')
        data = self.ok({'input': {'path': path}})
        extreme = [line for line in data['warnings'] if '极端值' in line]
        self.assertEqual(len(extreme), 1, '同类 warning 必须聚合为一条：%r' % (data['warnings'],))
        self.assertIn('3', extreme[0], '聚合 warning 必须带受影响列数')

    def test_tc_06_34a_unix_seconds_and_millis_are_parsed(self):
        seconds = self.write_text(
            'epoch-s.csv',
            'ts,q\n1577923200,1\n1578009600,2\n1578096000,3\n',
        )
        data = self.ok({'input': {'path': seconds}})
        self.assertEqual(data['interval'], '1d', '10 位 Unix 秒必须能算步长')
        self.assertEqual(data['timeRange']['start'], '1577923200', 'timeRange 保留原文本')

        millis = self.write_text(
            'epoch-ms.csv',
            'ts,q\n1577923200000,1\n1578009600000,2\n',
        )
        data_ms = self.ok({'input': {'path': millis}})
        self.assertEqual(data_ms['interval'], '1d', '13 位 Unix 毫秒必须能算步长')

    def test_tc_06_34b_ambiguous_slash_dates_warn_instead_of_guessing(self):
        path = self.write_text(
            'ambiguous.csv',
            'date,q\n2020-01-01,1\n03/01/2020,2\n2020-01-04,3\n',
        )
        data = self.ok({'input': {'path': path}})
        joined = '\n'.join(data['warnings'])
        self.assertIn('ISO', joined, '日/月歧义日期必须要求改用 ISO：%r' % (data['warnings'],))
        self.assertIn('03/01/2020', joined, 'warning 应点名示例值')

    def test_tc_06_34c_fully_unparseable_time_column_has_anomaly(self):
        path = self.write_text(
            'bad-time.csv',
            'date,q\nnot-a-date,1\nalso-bad,2\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertIn('UNPARSEABLE_TIME_COLUMN', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('UNPARSEABLE_TIME_COLUMN')]
        self.assertEqual(anomaly['count'], 2)
        self.assertIn('Unix', anomaly['message'], '必须提示 epoch 的可能性：%r' % (anomaly,))

    def test_tc_06_35_sentinel_values_are_flagged_without_changing_stats(self):
        path = self.write_text(
            'sentinel.csv',
            'date,q\n2020-01-01,1.0\n2020-01-02,-9999\n2020-01-03,9999\n'
            '2020-01-04,-999\n2020-01-05,-32768\n2020-01-06,2.0\n',
        )
        data = self.ok({'input': {'path': path}})
        self.assertIn('SUSPECT_SENTINEL', self.codes(data))
        anomaly = data['anomalies'][self.codes(data).index('SUSPECT_SENTINEL')]
        self.assertEqual(anomaly['column'], 'q')
        self.assertGreaterEqual(anomaly['count'], 4)
        # 示例必须能定位到「哪一天」（之前只给值，用户还是要自己去找）：
        # 格式是 `2020-01-02=-9999`。
        self.assertIn('2020-01-02=-9999', anomaly['examples'], '示例要带日期：%r' % (anomaly['examples'],))
        self.assertEqual(len(anomaly['examples']), len(set(anomaly['examples'])), '示例不得重复')
        q = self.column(data, 'q')
        self.assertEqual(q['min'], -32768, '哨兵只提示，不得改写统计')
        self.assertEqual(q['max'], 9999)
        self.assertTrue(
            any('哨兵' in line for line in data['warnings']),
            '必须有一条聚合 warning 说明疑似缺测哨兵：%r' % (data['warnings'],),
        )

    def test_tc_06_36_directory_path_is_rejected_explicitly(self):
        directory = os.path.join(self.tmpdir, 'a-directory.csv')
        os.makedirs(directory, exist_ok=True)
        error = self.expect_error({'input': {'path': directory}}, 'INVALID_INPUT')
        self.assertIn('目录', error['message'])
        self.assertNotIn('不受支持', error['message'])

    def test_tc_06_37_fallback_warning_has_no_internal_jargon(self):
        def broken(_times):
            raise ValueError("pytz.exceptions.UnknownTimeZoneError: 'Asia/Shanghai'")

        path = self.write_text('daily-jargon.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
        data = self.ok({'input': {'path': path}}, interval_fn=broken)
        joined = '\n'.join(data['warnings'])
        self.assertIn('内置', joined)
        for forbidden in ('detect_time_interval', 'pytz', 'Traceback', "'0h'"):
            self.assertNotIn(forbidden, joined, '面向用户的 warning 不得泄漏内部细节：%r' % (data['warnings'],))

        def zero(_times):
            return '0h'

        data_zero = self.ok({'input': {'path': path}}, interval_fn=zero)
        joined_zero = '\n'.join(data_zero['warnings'])
        self.assertNotIn('0h', joined_zero, '不得把上游返回值 "0h" 泄漏给用户')


# ----------------------------------------------------------------------
# TC-06-28：npz（有 numpy 才跑）
# ----------------------------------------------------------------------


class NpzTest(InspectTestBase):
    @unittest.skipUnless(
        importlib.util.find_spec('numpy') is not None,
        '.npz 读取需要 numpy（惰性 import）；系统 python3 未安装时跳过',
    )
    def test_tc_06_28_npz_columns(self):
        import numpy

        path = os.path.join(self.tmpdir, 'series.npz')
        numpy.savez(
            path,
            time=numpy.array(['2020-01-01', '2020-01-02', '2020-01-03']),
            q=numpy.array([1.0, 2.0, 3.0]),
        )
        data = self.ok({'input': {'path': path}, 'timeColumn': 'time'})
        self.assertEqual(data['rows'], 3)
        self.assertEqual(data['interval'], '1d')
        self.assertEqual([c['name'] for c in data['columns']], ['time', 'q'])

    @unittest.skipUnless(
        importlib.util.find_spec('numpy') is None,
        '本用例只在没有 numpy 的解释器上验证降级',
    )
    def test_tc_06_28b_npz_without_numpy_is_env_not_ready(self):
        path = self.write_bytes('series.npz', b'PK\x03\x04')
        code, envelope = self.run_main({'input': {'path': path}})
        # ENV_NOT_READY 属于"执行环境问题"，退出码是 1（与 diagnose 一致），不是输入错误 2
        self.assertEqual(code, 1, envelope)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'ENV_NOT_READY')
        self.assertIn('numpy', envelope['error']['message'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
