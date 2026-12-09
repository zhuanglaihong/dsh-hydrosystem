# 自制数据集

先用 `hydro_dataset { action: "create_template" }` 生成目录骨架，或按下面的布局准备 UTF-8 CSV 文件。准备好后，在「数据 → 添加已有数据集」选择自制目录，或在对话中调用 `register_local`。

## 日步长示例

```text
my_dataset/
├── attributes/
│   └── attributes.csv
├── timeseries/
│   ├── 1D_units_info.json
│   └── 1D/
│       └── basin_01.csv
└── shapes/
    └── basins.geojson
```

`attributes/attributes.csv` 包含流域编号和面积。编号与时序文件名一致，使用字母、数字和下划线。面积单位为 km²。可额外加入 WGS84 经度、纬度与流域名作为地图点位及标签。

```csv
basin_id,area,longitude,latitude,basin_name
basin_01,128.4,110.35,30.64,示例流域
```

`timeseries/1D/basin_01.csv` 的首列为 `time`，其余表头与单位文件中的变量名一致。缺测可留空或写 `NaN`。下例使用可用性核查和率定所需的标准变量名。

```csv
time,precipitation,potential_evapotranspiration,streamflow
2000-01-01,3.6,1.2,0.42
2000-01-02,0.0,1.1,0.38
2000-01-03,12.1,0.9,0.83
```

`timeseries/1D_units_info.json` 位于 `timeseries/` 下，每个步长对应一个单位文件。

```json
{
  "precipitation": "mm/d",
  "potential_evapotranspiration": "mm/d",
  "streamflow": "mm/d"
}
```

登记可选择 `1h`、`3h`、`1D`、`8D` 或 `1M`。同时提供多个步长时，每个步长都应有单位文件和逐流域 CSV。日步长时间可用 `YYYY-MM-DD`，小时数据要写明时分秒。

## 登记和检查

```text
hydro_dataset { action: "register_local", id: "my_dataset", reader: "selfmade", path: "/absolute/path/to/my_dataset", timeUnit: "1D" }
hydro_dataset { action: "check_integrity", dataset: "my_dataset" }
hydro_dataset { action: "check_usability", dataset: "my_dataset" }
```

目录完整性与数值可用性分别检查。可用性报告按流域列出检查窗口、可配对步数与缺测、负值和时间轴问题。

流域地图优先读取可识别的边界，亦可显示属性表中的点位。可选的 `shapes/basins.geojson` 使用 WGS84 和 GeoJSON `FeatureCollection`，每个要素的 `properties.basin_id` 与属性表一致。Shapefile 需保留坐标参考系和属性文件，例如同名 `.prj`、`.dbf` 与 `.shx`。
