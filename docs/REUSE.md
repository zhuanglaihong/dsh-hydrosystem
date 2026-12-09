# 产物和复用

水文工具的文件结果存放在 `$DSH_HOME/hydrosystem/artifacts/`。可以从工作台的「产物」页查看，也可以在 DSH 对话中通过 `hydro_workspace` 查询。结果带有产物 ID，可用于定位目录和后续分析。

| 类型 | 示例 | 默认按时间保留 |
| --- | --- | --- |
| `plot` | 水文图、流域 GeoJSON | 30 天 |
| `diagnose` | 模拟效果指标 | 90 天 |
| `convert` | 换算后的数据 | 7 天 |
| `series` | 提取后的时序文件 | 30 天 |
| `qc` | 时序质检或数据集核查报告 | 90 天 |
| `calibration` | 率定参数、拟合指标和模拟序列 | 无时间过期 |
| `simulation` | 模拟和验证结果 | 30 天 |

## 继续使用已有结果

从「产物」打开一条率定记录可查看结果，并发起验证期评估。在对话中，把率定产物中的 `calibration.json` 作为 `fromCalibration` 传给 `hydro_evaluate` 或 `hydro_simulate`。

带复用机制的工具根据工具版本、输入指纹、环境和标准化参数识别相同计算。修改时段、模型版本、参数范围或输入数据会形成不同结果。支持 `force` 的工具可用它强制重新计算。版本更新后，历史产物仍可按 ID 或文件路径查看。

```text
hydro_workspace { action: "list", dataset: "camels_us", class: "calibration" }
hydro_workspace { action: "prune", dryRun: true }
```

`dryRun` 先列出符合清理条件的产物，方便核对影响。
