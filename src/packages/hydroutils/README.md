# src/packages/hydroutils —— 适配层，不是水文包本体

**本目录不含任何水文算法。** 上游 `hydroutils` 包由 pip 安装到插件自有 venv 里，
位于：

```
$DSH_HOME/data/hydrosystem/venv/lib/python3.12/site-packages/hydroutils/
    ├── hydro_stat.py     stat_error / KGE / ecdf …
    ├── hydro_plot.py     plot_ts / plot_rainfall_runoff …
    ├── hydro_units.py    streamflow_unit_conv …
    └── …
```

## 三个不同的东西，别混

| 东西 | 位置 | 由谁提供 | 随 npm 包发布？ |
|---|---|---|---|
| **① 上游水文包** `hydroutils` | 插件 venv 的 `site-packages/` | PyPI（`pip install hydroutils==0.2.0`） | ❌ 不发布，装环境时下载 |
| **② 适配脚本** | 本目录 `python/*.py` | 我们手写，几十行 | ✅ 随包发布 |
| **③ 工具定义** | 本目录 `tools/*.js` | 我们手写（`defineTool`） | ✅ 随包发布 |

## 职责划分

```
tools/*.js     defineTool：参数 schema、模型可读描述、调用 bridge、把结果转 ContentBlock
                   ↓ 不知道 python 怎么起，不拼路径
python/*.py    读请求 JSON → import hydroutils → 调它的函数 → 输出信封 JSON
                   ↓ 在 venv 解释器下运行，所以第 ① 层可被 import
venv/bin/python   插件自有解释器（基底是 DSH 自带 Python 3.12）
```

`python/*.py` 里出现 `import hydroutils` 是**正确且唯一**的引用方式：它解析到
venv 的 `site-packages`，不是本目录。本目录永远不要复制上游源码进来。

## 为什么不把上游包打进 npm 包

1. **体积**：`hydroutils` 连同 matplotlib / cartopy / scipy / xarray 约数百 MB，远超 npm 包合理范围。
2. **跨平台**：PyPI 已提供各平台 wheel，自己预构建要为每个 OS+架构出产物（对照 DSH 官方的 `libreoffice-kit-darwin-arm64` 那套做法的成本）。
3. **版本与许可**：上游包独立版本、独立许可证；我们只在 `config.hydroutilsVersion` 声明版本，升级不动适配代码。
4. **可替换**：将来若换实现或换上游版本，只改 pip 版本，本目录代码不变。

## 新增一个水文包时

复制本目录的骨架为 `src/packages/<新包名>/`：

```
<新包名>/
├── README.md      写清"适配层"边界与上游包名/版本
├── index.js       export async function register<Name>(ctx, deps)
├── tools/         每个工具一个文件
└── python/        每个工具一个脚本
```

再在 `src/index.js` 按 `config.enabledPackages` 装配即可，`bridge/`、`artifacts/`、
`env/` 全部复用，不需要改。