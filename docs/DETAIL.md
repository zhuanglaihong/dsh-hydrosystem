# Hydrology toolkit

dsh-hydrosystem gives a DSH agent eight hydrology tools on top of the Python packages hydroutils 0.2.0, hydrodataset 0.3.0 and hydrodatasource 0.3.0. It manages datasets (registration, metadata, series reads), reports what is wrong with the data before any computation, scores a simulation against observations, draws the figures that would otherwise be assembled by hand, and stores every result in a library that later calls reuse instead of recomputing.

The three Python packages are installed from a lock file (104 packages, about 420 MB), so versions are pinned and behaviour is reproducible.

## Tools

| Tool | What it does |
| --- | --- |
| `hydro_workspace` | Environment and artifact management. Actions: `status` (environment readiness, interpreter source and version, optional capabilities, artifact counts), `ensure` (prepare the private Python environment), `list` (filter artifacts by dataset, basin, class, kind), `prune` (apply retention, with a dry run). The only tool that writes environment state or deletes artifacts. |
| `hydro_inspect` | Read-only inspection of a series: time step, time monotonicity, duplicate timestamps, missing share per column, constant columns, negative flow, extreme values. It computes no metrics, draws nothing, and writes no artifact. |
| `hydro_diagnose` | Aligns a simulated series with an observed series and returns NSE, KGE, RMSE, Bias, ubRMSE, Corr, R², FHV and FLV. Numbers only; it never produces a figure. |
| `hydro_plot` | Draws `timeseries`, `rainfall_runoff`, `scatter` (observed against simulated with the 1:1 line), `box`, `ecdf`, `heatmap`, `fdc` and `map`. Images only; it never produces metrics. |
| `hydro_convert` | Converts between flow, runoff depth and water-volume units, optionally using a basin area. It changes the unit of the values and nothing else. |

## Usage

1. Install the bundle from the DSH plugin market, or add the npm package to a profile. The bundle appears with its title, description and icon without being activated.
2. Prepare the environment once by calling `hydro_workspace` with action `ensure`. It creates a private virtual environment under `$DSH_HOME/data/hydrosystem/venv/`, installs the pinned upstream package, verifies that it imports, and records versions. Expect about 3 to 8 minutes and a few hundred megabytes of downloads; subsequent calls return in seconds. Nothing is installed into the Python runtime that ships with DSH.
3. Pass data as file paths (CSV, JSON or NPZ) with an optional column name, time column and unit. Inline arrays are accepted only for small series, up to 4096 samples by default; longer series must be files.
4. Label results with an optional dataset and basin id. When no dataset is given, it is derived from the parent directory of the input file plus a short hash and recorded in a small dataset registry, so artifact paths stay stable and readable.
5. Results are keyed by tool, tool version, normalized parameters, input fingerprints and environment fingerprint. Calling again with the same inputs returns the existing artifact instead of recomputing it; `force: true` rebuilds, and changed inputs or dependency versions invalidate the old artifact automatically.
6. Artifacts live in a global library at `$DSH_HOME/hydrosystem/artifacts/`, organized by dataset, then basin, then result type. Plot images are also copied into the workspace at `.dsh-hydrosystem/plots/` for convenient viewing; the library remains the authoritative copy.

## Output layout

| Location | Contents |
| --- | --- |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/plot/` | Figure directory per plot, with `figure.png` and `meta.json` |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/diagnose/` | `metrics-<key>.json` per diagnosis |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/convert/` | Converted series as CSV |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/series/` | One `data.csv` per series read |
| `$DSH_HOME/hydrosystem/dataset/` | Datasets (registrations point at paths; data is never copied) |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/_multi/` | Artifacts spanning several basins |
| `$DSH_HOME/data/hydrosystem/venv/` | The plugin's own Python environment |
| `$DSH_HOME/state/hydrosystem/` | `runtime.json`, logs, locks, prune state |
| `<workspace>/.dsh-hydrosystem/plots/` | Mirrored figures |

## Limitations

| Limitation | Effect |
| --- | --- |
| The environment needs network access | The first install is about 420 MB; an offline machine cannot finish it. Failures are reported by category (network, permissions, build, version) rather than as a raw log. |
| Python 3.10 or newer is required | hydrodataset and hydrodatasource 0.3.0 declare `Requires-Python >=3.10`; an older base interpreter is rejected with an explanation. |
| Self-made datasets have a strict layout | `attributes/attributes.csv` needs `basin_id` and `area`; each `timeseries/<unit>/<basin>.csv` must start with a column named `time` and its other columns must match the keys in `timeseries/<unit>_units_info.json`; basin ids may only use letters, digits and underscores. `create_template` writes a valid scaffold and `register_local` / `status` check every rule and say what is missing. |
| cartopy is optional and heavy | It depends on GEOS and PROJ and may fail to install. When it is missing, the `map` plot kind is removed from the reported capabilities; the other seven plot kinds and all computation tools keep working, and `status` reports the missing capability. |
| Chinese figure labels need a font | Labels use SimHei. Where the font is absent, as is typical on macOS, labels fall back to English and the call returns a warning instead of failing. |
| Plotting rejects mixed units | Series with different units are not overlaid; convert them first. |
| Diagnosis and plotting do not overlap | `hydro_diagnose` never draws, `hydro_plot` never scores. Calling the wrong one is a user error, not a fallback. |
| Artifacts expire | Figures are kept 30 days, diagnostics 90 days, series 30 days, conversions 7 days, then may be deleted automatically. A retention value of `null` disables deletion for that class. |
| Not in this package | Calibration, model runs, flood event extraction, forecast correction, an expert agent preset and a dedicated UI are not included; the plan schedules them as later stages or as separate packages. |

## Requirements

DSH `>=0.2.2-rc.1 <0.3.0` and Node.js `>=22`. The Python environment is created by the plugin; the interpreter DSH ships with (3.12) is preferred as the base, a system `python3` is used when that one cannot be found.

## License

MIT.
