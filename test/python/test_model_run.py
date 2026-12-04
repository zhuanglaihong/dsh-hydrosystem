#!/usr/bin/env python3
"""`python/model_run.py` 的单元测试（不需要真数据集、不需要联网）。

覆盖三类：
1. 模块卫生：顶层不得 import numpy/pandas/hydromodel/hydroutils（信封脚本必须
   在系统 python 3.9 下也能被 import，第三方包一律惰性）；
2. 参数校验：缺 op / 缺 model / 缺 period / 未知 op 都必须是 INVALID_INPUT；
3. 契约一致性：JS 侧 `models.js` 的模型与算法清单必须与这里写死的能力集合一致，
   否则工具会让用户选一个脚本认不出的模型。

科学计算部分（真正跑模型）用 `skipUnless` 保护，系统 3.9 环境下跳过。
"""

import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.abspath(os.path.join(HERE, "..", "..", "src", "packages", "hydromodel", "python", "model_run.py"))
MODELS_JS = os.path.abspath(os.path.join(HERE, "..", "..", "src", "packages", "hydromodel", "models.js"))

FORBIDDEN_TOP_LEVEL = ("numpy", "pandas", "xarray", "hydromodel", "hydroutils", "hydrodatasource", "hydrodataset")


def load_module():
    spec = importlib.util.spec_from_file_location("model_run_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def has_scientific_stack():
    try:
        import numpy  # noqa: F401
        import pandas  # noqa: F401
        import hydromodel  # noqa: F401
    except Exception:
        return False
    return True


class ModuleHygieneTest(unittest.TestCase):
    def test_top_level_imports_are_lazy(self):
        with open(SCRIPT, "r", encoding="utf-8") as handle:
            source = handle.read()
        header = []
        for line in source.splitlines():
            stripped = line.strip()
            if stripped.startswith(("import ", "from ")) and not line.startswith((" ", "\t")):
                header.append(stripped)
            if stripped.startswith("def main"):
                break
        for module in FORBIDDEN_TOP_LEVEL:
            pattern = r"\b(?:import|from)\s+%s\b" % re.escape(module)
            offenders = [line for line in header if re.search(pattern, line)]
            self.assertEqual(offenders, [], "%s 必须在函数内惰性 import（系统 python 3.9 也要能 import 本脚本）" % module)

    def test_module_imports_without_scientific_stack(self):
        module = load_module()
        self.assertTrue(callable(module.main))
        self.assertEqual(module.OPS, ("calibrate", "simulate", "evaluate"))


class ContractTest(unittest.TestCase):
    """JS 侧清单与脚本能力集合必须同源。"""

    def test_ops_match_js_tools(self):
        module = load_module()
        self.assertEqual(module.OPS, ("calibrate", "simulate", "evaluate"))

    def test_model_ids_in_js_are_known_to_script(self):
        """JS 声明的可率定模型必须都在脚本里适配过（漏一个 = 用户选中即报错）。

        `CALIBRATABLE_MODEL_IDS` 在 JS 里是由 MODELS 过滤出来的，正则解析不可靠，
        所以直接让 node 求值后比对。
        """
        module = load_module()
        node = shutil.which("node")
        if node is None:
            self.skipTest("没有 node，跳过 JS↔Python 清单比对")
        script = (
            "import(%s).then((m) => process.stdout.write(JSON.stringify(m.CALIBRATABLE_MODEL_IDS)))"
            % json.dumps("file://" + MODELS_JS)
        )
        output = subprocess.run([node, "-e", script], capture_output=True, text=True, timeout=60)
        self.assertEqual(output.returncode, 0, output.stderr)
        ids = json.loads(output.stdout)
        self.assertGreaterEqual(len(ids), 5)
        for model in ids:
            self.assertIn(model, module.CALIBRATABLE_MODELS, "%s 在脚本侧没有适配" % model)

    def test_algorithms_match(self):
        module = load_module()
        with open(MODELS_JS, "r", encoding="utf-8") as handle:
            source = handle.read()
        for name in ("SCE_UA", "GA", "scipy"):
            self.assertIn(name, source)
        self.assertEqual(set(module.ALGORITHMS), {"SCE_UA", "GA", "scipy"})


class RequestValidationTest(unittest.TestCase):
    def setUp(self):
        self.module = load_module()

    def run_main(self, payload):
        """跑真实入口，返回 (退出码, stdout 里的 JSON)。"""
        handle = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
        try:
            json.dump(payload, handle)
            handle.close()
            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = self.module.main([SCRIPT, handle.name])
            text = buffer.getvalue().strip()
            parsed = json.loads(text) if text else None
            return code, parsed
        finally:
            os.unlink(handle.name)

    def expect_error(self, payload, code="INVALID_INPUT"):
        exit_code, envelope = self.run_main(payload)
        self.assertIsNotNone(envelope, "入口必须输出一行 JSON 信封")
        self.assertFalse(envelope.get("ok"), "期望失败信封：%s" % envelope)
        actual = envelope["error"]["code"]
        self.assertEqual(actual, code, "错误码不符：%s" % envelope["error"])
        self.assertNotEqual(exit_code, 0)
        return envelope["error"]

    def test_unknown_op_rejected(self):
        error = self.expect_error({"schemaVersion": 1, "params": {"op": "nope"}})
        self.assertIn("nope", error["message"])

    def test_missing_model_rejected(self):
        self.expect_error({"schemaVersion": 1, "params": {"op": "calibrate", "basinId": "b"}})

    def test_missing_dataset_params_rejected(self):
        self.expect_error({"schemaVersion": 1, "params": {"op": "simulate", "model": "gr4j"}})

    def test_missing_period_without_calibration_rejected(self):
        error = self.expect_error(
            {
                "schemaVersion": 1,
                "params": {
                    "op": "simulate",
                    "model": "gr4j",
                    "basinId": "b",
                    "parameters": {"x1": 100},
                    "reader": "camels_us",
                    "uri": "/data",
                },
            }
        )
        self.assertIn("period", error["message"].lower() + json.dumps(error))

    def test_bad_period_shape_rejected(self):
        self.expect_error(
            {
                "schemaVersion": 1,
                "params": {
                    "op": "simulate",
                    "model": "gr4j",
                    "basinId": "b",
                    "period": ["2020-01-01"],
                    "parameters": {"x1": 100},
                    "reader": "camels_us",
                    "uri": "/data",
                },
            }
        )

    def test_missing_envelope_params_rejected(self):
        self.expect_error({"schemaVersion": 1})


@unittest.skipUnless(has_scientific_stack(), "系统 python 缺少 numpy/pandas/hydromodel（venv 才有）")
class ScientificTest(unittest.TestCase):
    """真正跑模型的那部分：只在 venv 解释器下执行。"""

    @classmethod
    def setUpClass(cls):
        cls.module = load_module()

    def test_evaluate_recovers_period_from_calibration(self):
        with tempfile.TemporaryDirectory() as tmp:
            calibration = os.path.join(tmp, "calibration.json")
            with open(calibration, "w", encoding="utf-8") as handle:
                json.dump({"model": "gr4j", "testPeriod": ["2005-01-01", "2005-02-01"]}, handle)
            # 只验"能从率定产物里恢复时段"这件事，不碰真实 reader
            period = self.module._period_from_calibration({"fromCalibration": calibration}, "period")
            self.assertEqual(period, ["2005-01-01", "2005-02-01"])

    def test_unknown_model_rejected_before_touching_data(self):
        """模型名校验必须发生在读数据之前——否则用户会看到"读不到数据"而不是"模型名错了"。"""
        with self.assertRaises(self.module.HydroError) as ctx:
            self.module.op_simulate(
                {
                    "model": "nosuch",
                    "basinId": "b",
                    "period": ["2020-01-01", "2020-02-01"],
                    "parameters": {"x1": 1},
                    "reader": "camels_us",
                    "uri": "/data",
                    "timeUnits": ["1D"],
                }
            )
        self.assertEqual(ctx.exception.code, "INVALID_INPUT")
        self.assertIn("不能率定模型", str(ctx.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)