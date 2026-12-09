# 接入日尺度 Python 模型

在「水文工作台 → 模型 → 接入模型」选择模型文件。先核对模型名、版本和参数范围，再确认运行可信代码。插件用合成序列做确定性试跑，成功后显示在「已接入」中。

可以直接导入这两个完整示例。

- [双水库日径流](../examples/model-onboarding/two_store_daily.py)
- [可变产流面积日径流](../examples/model-onboarding/variable_area_daily.py)

## 文件与接口

支持三种文件形态。

| 形态 | 要求 |
| --- | --- |
| 单个 `.py` | 顶层包含字面量清单 `HYDROSYSTEM_MODEL` 和 `simulate` 函数。 |
| 两个文件 | 同时选择 `model.py` 与 `model.yaml`。 |
| 单个 `.md` 或 `.txt` | 各包含一个带语言标记的 Python 和 YAML 代码块。 |

清单使用 `schema_version: "1.0"`，声明模型身份、日步长、确定性执行、参数顺序、参数单位与上下限。推荐预热步数也可写入清单。

```python
def simulate(forcing, parameters, basin_attributes):
    # 返回完整时段的径流深序列
    return {"streamflow": streamflow}
```

- 输入是 `precipitation` 和 `potential_evapotranspiration`，单位为 mm/day。可声明流域面积 `basin_area`，单位为 km²。
- `parameters` 是参数名到物理值的映射。每个参数必须有两个递增的有限上下限。
- 返回一维、有限、非负的 `streamflow`，单位为 mm/day，与输入等长并包含预热段。启用 `warmup.accepts_steps` 后，入口可接收 `warmup_steps`。
- 接入时会执行提交的 Python 代码。确认前应查阅代码来源和内容。

## 使用已接入模型

已接入模型按文件内容保存独立版本，生成 `modelRef`。模型页可直接发起率定。在对话中，先用 `hydro_model { action: "list" }` 或 `describe` 获取快照标识，再在 `hydro_calibrate`、`hydro_simulate` 或 `hydro_evaluate` 中使用该标识。接入模型的率定算法是 SCE-UA，每次选择一个流域，参数搜索范围应位于清单声明的边界内。
