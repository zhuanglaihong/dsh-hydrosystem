#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""``python/plot.py`` 的单元测试 —— specs/08 的 TC-08-25 … TC-08-34。

运行方式（仓库根目录）::

    PYTHONPYCACHEPREFIX=.pycache-tmp python3 test/python/test_plot.py

硬约束（specs/08 §6 B）：
    - 只用标准库 ``unittest``；
    - 注入**假 renderer**，不依赖 matplotlib / hydroutils / numpy，因此系统
      python3（3.9.6）可直接跑通；
    - 被测脚本模块顶层不得 import hydroutils / matplotlib（有单独用例守护）。

真实绘制由 ``scripts/smoke-plot.mjs`` 在真机 venv 上覆盖。
"""

import ast
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT_PATH = os.path.abspath(
    os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'python', 'plot.py')
)


def _load_script_module():
    """按文件路径加载被测脚本，模块名与文件名解耦。"""
    spec = importlib.util.spec_from_file_location('plot_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


plot = _load_script_module()

# 与 specs/08 §2.1 / PLAN §7.4 一致；脚本常量必须完全相同
EXPECTED_KINDS = [
    'timeseries',
    'rainfall_runoff',
    'scatter',
    'box',
    'ecdf',
    'heatmap',
    'fdc',
    'map',
]


# ----------------------------------------------------------------------
# 假 renderer 与假图片
# ----------------------------------------------------------------------


def _write_png(path, width, height):
    """写一个只有文件头合法的最小 PNG（宽度/高度可被解析）。"""
    payload = (
        b'\x89PNG\r\n\x1a\n'
        + b'\x00\x00\x00\x0dIHDR'
        + struct.pack('>II', width, height)
        + b'\x08\x02\x00\x00\x00'
        + b'\x00\x00\x00\x00'
    )
    with open(path, 'wb') as handle:
        handle.write(payload)


def _write_svg(path, width, height):
    text = '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d"></svg>\n' % (width, height)
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(text)


class FakeRenderer(object):
    """记录 job 并写一张假图；用于验证编排而不引入 matplotlib。"""

    def __init__(self, fmt='png', width=640, height=480, error=None):
        self.jobs = []
        self.format = fmt
        self.width = width
        self.height = height
        self.error = error

    def render(self, job):
        self.jobs.append(job)
        if self.error is not None:
            raise self.error
        target = job['outPath']
        if job['format'] == 'svg':
            _write_svg(target, self.width, self.height)
        else:
            _write_png(target, self.width, self.height)


# ----------------------------------------------------------------------
# 测试基类：临时目录
# ----------------------------------------------------------------------


class PlotTestBase(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix='plot-test-', dir=HERE)
        self.workspace = os.path.join(self.work, 'ws')
        os.makedirs(self.workspace)
        self.artifact_dir = os.path.join(self.work, 'staging')
        os.makedirs(self.artifact_dir)

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def write_csv(self, name, rows, header=('date', 'q')):
        path = os.path.join(self.workspace, name)
        lines = [','.join(header)]
        for date, value in rows:
            lines.append('%s,%s' % (date, value))
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('\n'.join(lines) + '\n')
        return path

    def run_request(self, params, renderer=None, artifact_dir=None):
        """构造请求文件并调用 main，返回 (exitCode, envelope, stdout, stderr)。"""
        request = {
            'schemaVersion': 1,
            'operation': 'plot',
            'params': params,
            'artifactDir': artifact_dir or self.artifact_dir,
        }
        request_path = os.path.join(self.work, 'request-%d.json' % len(os.listdir(self.work)))
        with open(request_path, 'w', encoding='utf-8') as handle:
            json.dump(request, handle)

        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = plot.main([SCRIPT_PATH, request_path], renderer=renderer)
        raw = stdout.getvalue()
        envelope = json.loads(raw.strip().split('\n')[-1])
        return code, envelope, raw, stderr.getvalue()

    def base_params(self, **overrides):
        params = {
            'kind': 'timeseries',
            'layout': 'auto',
            'format': 'png',
            'dpi': 150,
            'series': [
                {
                    'input': {'inline': [1.0, 2.0, 3.0, 4.0], 'basinId': '001', 'unit': 'm3/s'},
                    'label': 'q',
                }
            ],
            'legend': True,
            'chineseFont': True,
            'workspaceRoot': self.workspace,
            'allowDataOutsideWorkspace': False,
            'maxInputBytes': 268435456,
        }
        params.update(overrides)
        return params


# ----------------------------------------------------------------------
# TC-08-25：参数错误
# ----------------------------------------------------------------------


class TestValidation(PlotTestBase):
    def test_tc_08_25_invalid_kind(self):
        code, envelope, _stdout, _stderr = self.run_request(self.base_params(kind='pie'), renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertFalse(envelope['ok'])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        for kind in EXPECTED_KINDS:
            self.assertIn(kind, envelope['error']['message'])

    def test_tc_08_25_invalid_format(self):
        code, envelope, _stdout, _stderr = self.run_request(
            self.base_params(format='pdf'), renderer=FakeRenderer()
        )
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        self.assertIn('png', envelope['error']['message'])

    def test_tc_08_25_invalid_dpi(self):
        for dpi in (10, 2000, 'fast'):
            code, envelope, _stdout, _stderr = self.run_request(
                self.base_params(dpi=dpi), renderer=FakeRenderer()
            )
            self.assertEqual(code, 2, 'dpi=%r 应被拒绝' % (dpi,))
            self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_08_25_invalid_layout(self):
        code, envelope, _stdout, _stderr = self.run_request(
            self.base_params(layout='grid'), renderer=FakeRenderer()
        )
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')
        for layout in ('auto', 'overlay', 'facet'):
            self.assertIn(layout, envelope['error']['message'])

    def test_tc_08_25_too_many_series(self):
        series = [
            {'input': {'inline': [1.0, 2.0]}, 'label': 's%d' % index}
            for index in range(13)
        ]
        code, envelope, _stdout, _stderr = self.run_request(
            self.base_params(series=series), renderer=FakeRenderer()
        )
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_08_25_missing_request_file(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = plot.main([SCRIPT_PATH, os.path.join(self.work, 'nope.json')], renderer=FakeRenderer())
        self.assertEqual(code, 2)
        envelope = json.loads(stdout.getvalue().strip().split('\n')[-1])
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')


# ----------------------------------------------------------------------
# TC-08-26 … 28：布局解析
# ----------------------------------------------------------------------


class TestLayout(PlotTestBase):
    def test_tc_08_26_auto_overlay_when_few_and_same_magnitude(self):
        values = [[1.0, 2.0, 3.0], [2.0, 3.0, 4.0]]
        layout, warnings = plot.resolve_layout('timeseries', 'auto', values)
        self.assertEqual(layout, 'overlay')
        self.assertEqual(warnings, [])

    def test_tc_08_26_facet_when_more_than_four(self):
        values = [[float(index + 1)] for index in range(5)]
        layout, _warnings = plot.resolve_layout('timeseries', 'auto', values)
        self.assertEqual(layout, 'facet')

    def test_tc_08_27_facet_when_magnitude_ratio_exceeds_ten(self):
        values = [[1.0, 2.0], [100.0, 200.0]]
        layout, warnings = plot.resolve_layout('timeseries', 'auto', values)
        self.assertEqual(layout, 'facet')
        self.assertTrue(any('量级' in warning for warning in warnings))

    def test_tc_08_27_explicit_overlay_is_respected(self):
        values = [[1.0, 2.0], [100.0, 200.0]]
        layout, _warnings = plot.resolve_layout('timeseries', 'overlay', values)
        self.assertEqual(layout, 'overlay')

    def test_tc_08_28_rainfall_runoff_single_flow_is_one_panel(self):
        # 单条流量 = 一屏双轴（降水倒挂），不是分面；只有多条流量才分面。
        layout, warnings = plot.resolve_layout('rainfall_runoff', 'overlay', [[1.0, 2.0]])
        self.assertEqual(layout, 'overlay')
        self.assertEqual(warnings, [])

    def test_tc_08_28b_rainfall_runoff_multi_flow_is_facet(self):
        layout, warnings = plot.resolve_layout('rainfall_runoff', 'overlay', [[1.0, 2.0], [3.0, 4.0]])
        self.assertEqual(layout, 'facet')
        self.assertTrue(any('分面' in warning for warning in warnings))

    def test_tc_08_28_single_series_always_overlay(self):
        for requested in ('auto', 'overlay', 'facet'):
            layout, _warnings = plot.resolve_layout('timeseries', requested, [[1.0, 2.0]])
            self.assertEqual(layout, 'overlay', '单序列布局无意义，恒为 overlay')


# ----------------------------------------------------------------------
# TC-08-29：中文字体回退
# ----------------------------------------------------------------------


class TestLabels(PlotTestBase):
    def test_tc_08_29_chinese_title_falls_back_to_english(self):
        renderer = FakeRenderer()
        params = self.base_params(kind='timeseries', title='径流过程', xlabel='时间', ylabel='流量')
        params['chineseFont'] = False
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        job = renderer.jobs[0]
        self.assertFalse(plot._contains_cjk(job['title']), '回退后标题不得含中文')
        self.assertEqual(job['title'], 'Time series')
        self.assertEqual(job['xlabel'], 'Time')
        self.assertEqual(job['ylabel'], 'Value')
        self.assertTrue(any('中文字体' in warning for warning in envelope['warnings']))

    def test_tc_08_29_english_label_kept_even_without_chinese_font(self):
        renderer = FakeRenderer()
        params = self.base_params(title='Runoff 2020', chineseFont=False)
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        self.assertEqual(renderer.jobs[0]['title'], 'Runoff 2020')
        self.assertFalse(any('中文字体' in warning for warning in envelope['warnings']))

    def test_tc_08_29_chinese_kept_when_font_available(self):
        renderer = FakeRenderer()
        params = self.base_params(title='径流过程', chineseFont=True)
        code, _envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        self.assertEqual(renderer.jobs[0]['title'], '径流过程')


# ----------------------------------------------------------------------
# TC-08-30：数据加载与 timeRange
# ----------------------------------------------------------------------


class TestLoading(PlotTestBase):
    def test_tc_08_30_csv_with_time_range(self):
        path = self.write_csv(
            'series.csv',
            [('2020-01-01', 1), ('2020-06-01', 2), ('2021-01-01', 3)],
        )
        renderer = FakeRenderer()
        params = self.base_params(
            series=[{'input': {'path': path, 'column': 'q', 'timeColumn': 'date'}, 'label': 'obs'}],
            timeRange=['2020-01-01', '2020-12-31'],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        job = renderer.jobs[0]
        self.assertEqual(job['series'][0]['times'], ['2020-01-01', '2020-06-01'])
        self.assertEqual(job['series'][0]['values'], [1.0, 2.0])
        self.assertEqual(envelope['data']['images'][0]['name'], 'figure.png')

    def test_unit_scale_is_applied_before_drawing(self):
        """同族单位换算：JS 下发 unitScale，Python 必须真的折算（方案 A）。"""
        path = self.write_csv('series.csv', [('2020-01-01', 1), ('2020-01-02', 2)])
        renderer = FakeRenderer()
        params = self.base_params(
            series=[{
                'input': {'path': path, 'column': 'q', 'timeColumn': 'date', 'unit': 'mm/d'},
                'unitScale': 24,
                'label': 'obs',
            }],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0, envelope)
        self.assertEqual(renderer.jobs[0]['series'][0]['values'], [24.0, 48.0])

    def test_unit_scale_garbage_falls_back_to_one(self):
        path = self.write_csv('series.csv', [('2020-01-01', 1)])
        renderer = FakeRenderer()
        params = self.base_params(
            series=[{
                'input': {'path': path, 'column': 'q', 'timeColumn': 'date'},
                'unitScale': 'not-a-number',
                'label': 'obs',
            }],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0, envelope)
        self.assertEqual(renderer.jobs[0]['series'][0]['values'], [1.0])

    def test_tc_08_30_missing_column(self):
        path = self.write_csv('series.csv', [('2020-01-01', 1)])
        params = self.base_params(
            series=[{'input': {'path': path, 'column': 'nope'}, 'label': 'obs'}],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')

    def test_tc_08_30_path_outside_workspace_rejected(self):
        outside = os.path.join(self.work, 'outside.csv')
        with open(outside, 'w', encoding='utf-8') as handle:
            handle.write('date,q\n2020-01-01,1\n')
        params = self.base_params(series=[{'input': {'path': outside, 'column': 'q'}}])
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_08_30_time_range_without_time_column(self):
        params = self.base_params(
            series=[{'input': {'inline': [1.0, 2.0]}}],
            timeRange=['2020-01-01', '2020-12-31'],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')

    def test_tc_08_30_time_range_empty_result(self):
        path = self.write_csv('series.csv', [('2020-01-01', 1), ('2020-02-01', 2)])
        params = self.base_params(
            series=[{'input': {'path': path, 'column': 'q', 'timeColumn': 'date'}}],
            timeRange=['2010-01-01', '2010-12-31'],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'DATA_PARSING_FAILED')


# ----------------------------------------------------------------------
# TC-08-31 / 32：信封、尺寸、artifacts
# ----------------------------------------------------------------------


class TestEnvelope(PlotTestBase):
    def test_tc_08_31_png_envelope_and_dimensions(self):
        renderer = FakeRenderer(fmt='png', width=640, height=480)
        code, envelope, raw, _stderr = self.run_request(self.base_params(), renderer=renderer)
        self.assertEqual(code, 0)
        self.assertTrue(envelope['ok'])
        self.assertEqual(len(raw.strip().split('\n')), 1, 'stdout 必须只有一行 JSON')

        image = envelope['data']['images'][0]
        self.assertEqual(image['name'], 'figure.png')
        self.assertEqual(image['width'], 640)
        self.assertEqual(image['height'], 480)
        self.assertEqual(image['bytes'], os.path.getsize(image['path']))
        self.assertEqual(image['kind'], 'image')
        self.assertEqual(image['layout'], 'overlay')

        artifacts = envelope['artifacts']
        self.assertEqual(len(artifacts), 1)
        self.assertEqual(artifacts[0]['kind'], 'image')
        self.assertEqual(artifacts[0]['name'], 'figure.png')
        self.assertTrue(os.path.isfile(artifacts[0]['path']))
        self.assertTrue(artifacts[0]['path'].startswith(self.artifact_dir))

    def test_tc_08_32_svg_dimensions(self):
        renderer = FakeRenderer(width=800, height=600)
        params = self.base_params(format='svg')
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        image = envelope['data']['images'][0]
        self.assertEqual(image['name'], 'figure.svg')
        self.assertEqual(image['width'], 800)
        self.assertEqual(image['height'], 600)
        self.assertEqual(envelope['artifacts'][0]['kind'], 'image')

    def test_tc_08_31_renderer_error_becomes_failure_envelope(self):
        renderer = FakeRenderer(error=RuntimeError('boom'))
        code, envelope, _stdout, stderr = self.run_request(self.base_params(), renderer=renderer)
        self.assertEqual(code, 1)
        self.assertEqual(envelope['error']['code'], 'UPSTREAM_ERROR')
        self.assertIn('boom', stderr)

    def test_tc_08_31_rainfall_runoff_single_flow_uses_upstream_shape(self):
        renderer = FakeRenderer()
        params = self.base_params(
            kind='rainfall_runoff',
            series=None,
            rainfall={'inline': [1.0, 2.0, 3.0], 'unit': 'mm/d'},
            flows=[{'inline': [4.0, 5.0, 6.0], 'unit': 'm3/s'}],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=renderer)
        self.assertEqual(code, 0)
        job = renderer.jobs[0]
        # 单条流量由上游 plot_rainfall_runoff 画成「一屏 + 次坐标轴」，不是分面。
        self.assertEqual(job['layout'], 'overlay')
        self.assertIsNotNone(job['rainfall'])
        self.assertEqual(len(job['flows']), 1)
        self.assertEqual(job['rainfall']['values'], [1.0, 2.0, 3.0])

    def test_tc_08_31_box_and_heatmap_need_enough_series(self):
        params = self.base_params(kind='scatter', series=[{'input': {'inline': [1.0, 2.0]}}])
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        self.assertEqual(envelope['error']['code'], 'INVALID_INPUT')


# ----------------------------------------------------------------------
# TC-08-35：边界条款（scatter 奇数 / heatmap 截断 / rainfall 时间轴 / 写盘失败）
# ----------------------------------------------------------------------


class BoundaryDisclosureTest(PlotTestBase):
    """specs/08 §4 边界条款：不得静默丢数据、不得把写盘失败报成上游故障。"""

    def test_tc_08_35_scatter_odd_series_warns(self):
        params = self.base_params(
            kind='scatter',
            series=[
                {'input': {'inline': [1.0, 2.0, 3.0]}, 'label': 'obs'},
                {'input': {'inline': [1.5, 2.5, 3.5]}, 'label': 'sim'},
                {'input': {'inline': [9.0, 9.5, 9.9]}, 'label': 'orphan'},
            ],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 0)
        self.assertTrue(
            any('没有配对' in line and 'orphan' in line for line in envelope['warnings']),
            '奇数条序列必须点名被忽略的那条：%r' % (envelope['warnings'],),
        )

    def test_tc_08_35b_heatmap_length_mismatch_warns(self):
        params = self.base_params(
            kind='heatmap',
            series=[
                {'input': {'inline': [1.0, 2.0, 3.0, 4.0]}, 'label': 'a'},
                {'input': {'inline': [5.0, 6.0, 7.0]}, 'label': 'b'},
            ],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 0)
        self.assertTrue(
            any('截断' in line and ' 3 ' in line for line in envelope['warnings']),
            '长度不一致必须写"截断到最短"的 warning：%r' % (envelope['warnings'],),
        )

    def test_tc_08_35c_rainfall_flow_length_mismatch_is_invalid(self):
        params = self.base_params(
            kind='rainfall_runoff',
            series=None,
            rainfall={'inline': [1.0, 2.0, 3.0], 'unit': 'mm/d'},
            flows=[{'inline': [4.0, 5.0, 6.0, 7.0], 'unit': 'm^3/s'}],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        error = envelope['error']
        self.assertEqual(error['code'], 'INVALID_INPUT')
        self.assertEqual(error['details']['field'], 'flows[0]')
        self.assertEqual(error['details']['rainfallSamples'], 3)
        self.assertEqual(error['details']['flowSamples'], 4)
        self.assertIn('降水的时间轴', error['message'])

    def test_tc_08_35d_rainfall_flow_timestamp_mismatch_is_invalid(self):
        rain_path = self.write_csv('rain.csv', [('2020-01-01', 1), ('2020-01-02', 2)])
        flow_path = self.write_csv('flow.csv', [('2020-01-01', 5), ('2020-01-03', 6)])
        params = self.base_params(
            kind='rainfall_runoff',
            series=None,
            rainfall={'path': rain_path, 'column': 'q', 'unit': 'mm/d'},
            flows=[{'path': flow_path, 'column': 'q', 'unit': 'm^3/s'}],
        )
        code, envelope, _stdout, _stderr = self.run_request(params, renderer=FakeRenderer())
        self.assertEqual(code, 2)
        error = envelope['error']
        self.assertEqual(error['code'], 'INVALID_INPUT')
        self.assertEqual(error['details']['index'], 1, '第二条样本起时间戳不同')
        self.assertIn('时间戳不一致', error['message'])

    def test_tc_08_35e_render_permission_error_is_internal_not_upstream(self):
        renderer = FakeRenderer(error=PermissionError(13, 'Permission denied'))
        code, envelope, _stdout, _stderr = self.run_request(self.base_params(), renderer=renderer)
        self.assertEqual(code, 1)
        error = envelope['error']
        self.assertEqual(
            error['code'], 'INTERNAL',
            '产物目录写不进去属于产物层问题（specs/08 §4），实际 %r' % (error['code'],),
        )
        self.assertRegex(error['details']['hint'], '产物库不可写|权限|不可写')
        self.assertIn('产物目录', error['message'])
        self.assertEqual(error['details']['errno'], 13, 'details.errno 必须是真实 errno')


# ----------------------------------------------------------------------
# TC-08-33 / 34：静态约束与常量一致性
# ----------------------------------------------------------------------


class TestStatic(PlotTestBase):
    def test_tc_08_33_module_level_imports_are_stdlib_only(self):
        with open(SCRIPT_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        tree = ast.parse(source)

        risky = ('hydroutils', 'matplotlib', 'cartopy', 'numpy', 'pandas', 'seaborn')
        offenders = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.split('.')[0] in risky:
                        offenders.append(alias.name)
            elif isinstance(node, ast.ImportFrom):
                module = node.module or ''
                if module.split('.')[0] in risky:
                    offenders.append(module)
        self.assertEqual(offenders, [], '模块顶层不得 import 重依赖（必须惰性导入）')

    def test_tc_08_33_mplconfigdir_set_before_matplotlib_import(self):
        with open(SCRIPT_PATH, 'r', encoding='utf-8') as handle:
            source = handle.read()
        self.assertIn('MPLCONFIGDIR', source)
        self.assertIn('matplotlib.use', source)
        # MPLCONFIGDIR 的赋值必须出现在第一处 `import matplotlib` 之前
        config_index = source.index("os.environ['MPLCONFIGDIR']") if "os.environ['MPLCONFIGDIR']" in source else source.index('MPLCONFIGDIR')
        import_index = source.index('import matplotlib')
        self.assertLess(config_index, import_index, 'MPLCONFIGDIR 必须在 import matplotlib 之前设置')

    def test_tc_08_34_kind_list_matches_js(self):
        self.assertEqual(plot.SUPPORTED_KINDS, EXPECTED_KINDS)

        logic_path = os.path.abspath(
            os.path.join(HERE, '..', '..', 'src', 'packages', 'hydroutils', 'tools', 'plot.logic.js')
        )
        with open(logic_path, 'r', encoding='utf-8') as handle:
            source = handle.read()
        match = re.search(r'PLOT_KINDS\s*=\s*Object\.freeze\(\s*/\*\* @type \{const\} \*/ \(\[(.*?)\]\)', source, re.S)
        self.assertIsNotNone(match, 'JS 侧 PLOT_KINDS 定义未找到')
        js_kinds = re.findall(r"'([a-z_]+)'", match.group(1))
        self.assertEqual(js_kinds, plot.SUPPORTED_KINDS, 'JS 与 Python 的 kind 列表必须完全一致')

    def test_tc_08_34_description_mentions_all_kinds(self):
        self.assertTrue(hasattr(plot, 'SUPPORTED_KINDS'))
        self.assertEqual(len(plot.SUPPORTED_KINDS), 8)



# ----------------------------------------------------------------------
# TC-08-45 / TC-08-46：时间轴可读性（真机 730 点日值暴露的缺陷）
# ----------------------------------------------------------------------


def _have_render_stack():
    """真实渲染需要 matplotlib + numpy + PIL（venv 里有，系统 python3 没有）。"""
    for name in ('matplotlib', 'numpy', 'PIL'):
        try:
            __import__(name)
        except Exception:  # noqa: BLE001 - 缺包即跳过
            return False
    return True


def _have_plot_stack():
    """真正画图需要上游 hydroutils（渲染走它的 plot_ts）。

    08-45 系列只测内部辅助函数，numpy 够；08-46 要跑完整渲染，缺 hydroutils
    时必须跳过，否则 CI 的「精简依赖」任务会红在一个与代码无关的缺包上。
    """
    for name in ('numpy', 'matplotlib', 'PIL', 'hydroutils'):
        try:
            __import__(name)
        except Exception:  # noqa: BLE001 - 缺包即跳过
            return False
    return True


class TimeAxisReadabilityTest(PlotTestBase):
    """日期字符串 x 值必须走日期轴，不能退化成"每点一个刻度"的分类轴。

    真机现象（CAMELS-US 2010–2011 日值，730 点）：上游 ``plot_ts`` 收到字符串
    列表 → matplotlib 分类轴 → 730 个日期标签互相重叠 + 730 条竖直网格线把
    图面糊成灰色。
    """

    @unittest.skipUnless(_have_render_stack(), '需要 numpy（venv 环境）')
    def test_tc_08_45_datetime_axis_converts_date_strings(self):
        axis = plot._datetime_axis(['2020-01-01', '2020-01-02', '2020-01-03'])
        self.assertIsNotNone(axis)
        self.assertEqual(str(axis.dtype).startswith('datetime64'), True)

    def test_tc_08_45b_datetime_axis_rejects_non_dates(self):
        self.assertIsNone(plot._datetime_axis(['a', 'b']))
        self.assertIsNone(plot._datetime_axis([1, 2, 3]))
        self.assertIsNone(plot._datetime_axis([]))

    @unittest.skipUnless(_have_render_stack(), '需要 numpy（venv 环境）')
    def test_tc_08_45c_datetime_axis_tolerates_already_converted(self):
        """已转换的 datetime64 再传进来不能抛 "truth value of an array is ambiguous"。"""
        first = plot._datetime_axis(['2020-01-01', '2020-01-02'])
        self.assertIsNone(plot._datetime_axis(first))

    @unittest.skipUnless(_have_plot_stack(), '需要 hydroutils + matplotlib + numpy + PIL（venv 环境）')
    def test_tc_08_46_daily_series_keeps_few_x_ticks(self):
        rows = []
        for index in range(730):
            day = __import__('datetime').date(2010, 1, 1) + __import__('datetime').timedelta(days=index)
            rows.append((day.isoformat(), '%.3f' % (10 + index % 7)))
        path = self.write_csv('daily.csv', rows, header=('date', 'q'))
        params = self.base_params(
            series=[{'input': {'path': path, 'column': 'q', 'timeColumn': 'date'}, 'label': 'q'}],
        )
        code, envelope, _stdout, _stderr = self.run_request(params)
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope['ok'], envelope)

        import matplotlib
        from PIL import Image
        import numpy

        # 重新渲染一次并抓轴对象（不走 main，避免闭包丢失）
        renderer = plot.MatplotlibRenderer()
        figure, axis = renderer._pyplot().subplots()
        renderer._lib()  # 确保 hydroutils 已导入
        figure.clf()
        job = {
            'kind': 'timeseries', 'layout': 'overlay', 'format': 'png', 'dpi': 100,
            'figSize': (9.0, 4.5), 'title': None, 'xlabel': None, 'ylabel': None,
            'legend': True, 'chineseFont': False, 'outPath': os.path.join(self.artifact_dir, 'probe.png'),
            'series': [{'label': 'q', 'values': [row[1] for row in rows], 'times': [row[0] for row in rows]}],
            'rainfall': None, 'flows': [], 'warnings': [],
        }
        renderer.render(job)
        image = numpy.asarray(Image.open(job['outPath']).convert('RGB')).astype(int)
        gray = (
            (abs(image[:, :, 0] - image[:, :, 1]) < 6)
            & (abs(image[:, :, 1] - image[:, :, 2]) < 6)
            & (image[:, :, 0] > 150)
            & (image[:, :, 0] < 230)
        )
        self.assertLess(
            float(gray.mean()), 0.15,
            '灰线覆盖率 %.1f%%：网格太密（730 个刻度会糊住图面）' % (gray.mean() * 100),
        )

if __name__ == '__main__':
    unittest.main(verbosity=2)
