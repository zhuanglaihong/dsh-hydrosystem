# 自制数据集：让 agent 自己把数据变成标准格式

> 插件不提供"万能格式转换器"（猜列名/猜时间/猜单位/猜分隔符不可能穷举）。
> 插件提供**确定性接口 + 模板**——告诉 agent "标准格式长什么样"，agent 用它的通用能力（bash/python/pandas）把数据变成这个格式，再用 `hydro_inspect` 验证。

---

## 1. 标准目录布局（SelfMadeHydroDataset 要求的）

```
<数据集根>/
├── attributes/
│   └── attributes.csv          # 必须：basin_id + area 两列
├── timeseries/
│   └── <time_unit>/            # 1h / 3h / 1D / 8D / 1M（单选）
│       ├── <basin_1>.csv       # 文件名 == basin_id
│       ├── <basin_2>.csv
│       └── ...
│       └── <time_unit>_units_info.json   # 必须：变量单位（缺了上游读不出来）
└── shapes/                     # 可选：流域边界（shp/geojson）
```

## 2. attributes.csv 规范

```csv
basin_id,area
01013500,1200.5
01022500,856.0
```

- 列名必须 `basin_id` 和 `area`（大小写敏感）。
- `area` 单位 km²。
- basin_id 必须与 `timeseries/<unit>/` 下的文件名一一对应（不含 .csv 后缀）。
- **basin_id 只能用字母、数字、下划线**（`^[A-Za-z0-9_]+$`）。理由不是我们挑剔：上游
  `_get_batch_files()` 用正则 `…_batch_[A-Za-z0-9_]+_[A-Za-z0-9_]+\.nc` 匹配它自己的
  缓存文件，id 里带 `-`（如 `basin-a`）会让缓存匹配不上，**读出来是空数据集而且不报错**。
  把 `basin-a` 写成 `basin_a` 就行。

## 3. 时序文件规范（timeseries/<unit>/<basin>.csv）

```csv
time,streamflow,precipitation
2018-01-01,12.5,0.0
2018-01-02,11.2,5.3
2018-01-03,10.8,0.0
```

- **首列必须叫 `time`**（大小写敏感，上游硬要求）。
- 时间格式：`YYYY-MM-DD` 或 `YYYY-MM-DD HH:MM:SS`（用 `-` 不是 `/`）。
- 其余列 = 变量名（英文，自己起）。
- 缺测值留空或填 `NaN`（不要填 `-9999` / `-999` / `-32768` 等哨兵，`hydro_inspect` 会提示但不自动处理）。
- 分隔符：逗号 `,`。
- 编码：UTF-8。
- time_unit 映射：`1D` = 日、`1h` = 小时、`3h` = 3 小时、`8D` = 8 天、`1M` = 月。

## 4. `<time_unit>_units_info.json`（**必须**）

```json
{
  "flow": "mm/d"
}
```

- 位置：`timeseries/<time_unit>_units_info.json`（注意：**不在** `<unit>/` 目录里，是它的兄弟）。
- 内容：`{变量名: 单位}`。每个时间步长一个文件。
- **不是可选项**：上游 `set_data_source_describe()` 用 `glob("timeseries/*_units_info.json")`
  收集 `UNIT_FILES`，空列表会让 `read_ts_xrdataset` 抛 `StopIteration`、
  `read_attr_xrdataset` 抛 `IndexError`——数据集看着在，却完全读不了。
- **只有登记在这里的列才会被读**：CSV 里多出来的列会被静默忽略。`area` 是例外，
  它由 `attributes.csv` 提供且固定按 km² 解释。
- **列名必须与这里的键完全一致**（`flow`，不是 `flow(mm/d)`）：上游做的是
  "CSV 列名 ∩ units info 键"，对不上就整列丢掉，最后报
  `ValueError: var_lst must all be in Data variables: *empty*`——错误信息完全看不出是列名问题。
  单位写在 units info 里，不要写进列名。
- 改过列名/单位后如果读到空数据集：上游按数据集名缓存批次、不校验源文件是否变过。
  插件会自动清理**该数据集**的过期缓存并重试一次（`warnings` 里会说明）；
  也可以手工删掉上游缓存目录里 `<数据集名>_*.nc` 再试。
- `hydro_dataset {action:"create_template"}` 会自动生成这个文件（默认
  `{"flow": "<时间步长对应的径流深单位>"}`：`1h`→`mm/h`、`3h`→`mm/3h`、`1D`→`mm/d`、
  `8D`→`mm/8d`、`1M`→`mm/M`）。

## 5. Agent 的工作流（走一遍就是）

用户说"帮我导入 /path/to/raw/data 里的数据"：

1. **探查**：agent 用 bash/python 看原始数据长什么样（列名、时间格式、缺测值标记）。
2. **读模板**：agent 读这份 `SELF-MADE-DATASET.md`。
3. **转换**：agent 用 python/pandas 写脚本把原始数据变成标准布局：
   - 列名：`time` + 英文变量名（变量名要与 `timeseries/<unit>_units_info.json` 的键**完全一致**）
   - 时间：`YYYY-MM-DD`
   - attributes.csv：`basin_id,area`
   - 文件名 = basin_id
4. **校验**：agent 调 `hydro_inspect({path: "<output>/timeseries/1D/<basin>.csv", timeColumn: "time"})`，确认无报错。
5. **登记**：agent 调 `hydro_dataset {action:"register_local", id, reader:"selfmade", path, timeUnit}`。
6. **完成**：`hydro_dataset list` 可见，`hydro_catalog` 可查，`hydro_series` 可取。

> 直接用 `hydro_dataset {action:"create_template"}` 生成骨架最省事：目录树、`attributes.csv`
> 表头、`timeseries/<unit>/`、`<unit>_units_info.json` 都会建好，你只需要往里填数。

## 6. 常见问题

| 问题 | 解决 |
|---|---|
| 时间列是 Unix 时间戳 | agent 用 `pd.to_datetime(..., unit='s')` 转成 `YYYY-MM-DD` |
| 原始数据是 Excel | agent 用 `openpyxl` 或 `pandas.read_excel` 读，再写出 CSV |
| 原始列名叫 `日期` / `流量` / `降雨` | agent 改名：`日期→time`、`流量→streamflow`、`降雨→precipitation` |
| 缺测填了 `-9999` | agent 自己替换成 `NaN`（插件不自动处理哨兵值） |
| 多个 Locale / basin 分开存的 | agent 合并成一个标准目录 |
| 单位不知道 | agent 问用户，或从原始数据的说明文件/列名注释推断 |

## 7. 插件不替你做的事

- ❌ 不猜列名、不猜时间格式
- ❌ 不自动处理哨兵值（`-9999` 等）
- ❌ 不自动推断单位
- ❌ 不支持非逗号分隔符（agent 先转成逗号）
- ❌ 不支持非 UTF-8 编码（agent 先转码）
- ❌ 不支持 Excel 直接导入（agent 先转 CSV）

**这些 agent 自己做**——这是 agent（大模型）的通用能力范围，不需要插件提供工具。
