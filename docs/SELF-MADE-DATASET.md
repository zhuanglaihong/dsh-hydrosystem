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
│       └── <time_unit>_units_info.json   # 可选：变量单位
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

## 4. units_info.json（可选但推荐）

```json
{
  "streamflow": "m^3/s",
  "precipitation": "mm/d"
}
```

不写的话 agent 需要记住并每次告诉工具单位。

## 5. Agent 的工作流（走一遍就是）

用户说"帮我导入 /path/to/raw/data 里的数据"：

1. **探查**：agent 用 bash/python 看原始数据长什么样（列名、时间格式、缺测值标记）。
2. **读模板**：agent 读这份 `SELF-MADE-DATASET.md`。
3. **转换**：agent 用 python/pandas 写脚本把原始数据变成标准布局：
   - 列名：`time` + 英文变量名
   - 时间：`YYYY-MM-DD`
   - attributes.csv：`basin_id,area`
   - 文件名 = basin_id
4. **校验**：agent 调 `hydro_inspect({path: "<output>/timeseries/1D/<basin>.csv", timeColumn: "time"})`，确认无报错。
5. **登记**：agent 调 `hydro_dataset register --id <数据集名> --path <output>`。
6. **完成**：`hydro_dataset list` 可见，`hydro_catalog` 可查，`hydro_series` 可取。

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
