# `test/robustness/python` —— 让 Node 侧能跑**真** `diagnose.py`

`src/packages/hydroutils/tools/diagnose.logic.js` 不读文件（specs/07 R12：数据解析
在 Python 侧），所以 CSV 的 BOM/CRLF、千分位、占位符、时间格式、相对路径解析
这些"真实数据脏乱差"的问题，只能在 `python/diagnose.py` 上验证。

零依赖环境没有 hydroutils/numpy，无法算指标。`driver.py` 因此按
`test/python/test_diagnose.py` 的同一手法注入假 `stat_fn`，**其余全走真实现**：

```
node -B test/robustness/python/driver.py <request.json>
  stdout : diagnose.py 的**一行**信封 JSON（夹具不打印任何其它东西）
  exit   : 0 成功 / 2 输入错误 / 1 执行失败（原样透传）
```

## 运行

```bash
# 整套健壮性测试（Node 侧统一驱动，Python 由子进程起）
node --test test/robustness/

# 直接跑单个请求（手工复现时用）
PYTHONPYCACHEPREFIX=test/robustness/.tmp/pycache \
DIAG_FAKE_STAT=normal \
python3 -B test/robustness/python/driver.py /path/to/request.json
```

`DIAG_FAKE_STAT` 取值（模拟上游不同失败形态，见 `driver.py`）：

| 值 | 语义 |
|---|---|
| `normal` | 与 `test/python` 的 `fake_stat` 等价，用于管道/对齐类断言 |
| `nan` | NSE/KGE/Corr/R2 返回 NaN（numpy 在常量序列上的典型结果） |
| `zero_division` | 观测和为零时 FHV/FLV 抛 `ZeroDivisionError`（上游"硬失败"） |
| `missing_key` | 少回 `FLV`（模拟上游版本差异） |

## 边界与清理

- 临时文件一律由 `test/robustness/diagnose.robustness.test.mjs` 建在
  `test/robustness/.tmp/` 下，`after()` 里整棵删除；**本目录不产生任何数据文件**。
- Python 字节码：子进程统一带 `-B` + `PYTHONPYCACHEPREFIX=<.tmp>/pycache`，
  不写 `~/Library/Caches`（本机沙箱禁止）与源码目录旁 `__pycache__`。
- `.gitignore` **没有**覆盖 `test/robustness/.tmp/`。正常跑完是干净的（目录被删），
  但用例中途崩溃会留下未跟踪文件；建议把 `test/robustness/.tmp/` 加进 `.gitignore`
  （本 suite 的作者按约定没有改 `.gitignore`）。

## 关于"红灯"

`diagnose.robustness.test.mjs` 里有 8 条 `[RED]` 用例是**故意**写成失败的：
它们复现的是当前实现里真实存在的缺陷（重复时间戳错配、路径穿越、`io` 形状不匹配等）。
修好对应实现后，这些用例应转绿——它们是缺陷的回归测试，不是环境问题。