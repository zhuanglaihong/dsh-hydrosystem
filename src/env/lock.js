// @ts-check
/**
 * 运行环境的版本权威清单（**自动生成，不要手改**）。
 *
 * 来源：`packaging/requirements.lock.txt`，由 `node scripts/sync-lock.mjs` 编译。
 * 两边不一致会被 `test/unit/lock-sync.test.mjs` 判红。
 *
 * 为什么是"够用闭包"而不是上游声明的全闭包：全闭包实测安装后 venv 1.3 GB，
 * 其中约 870 MB 是运行期永不 import 的东西（mkdocs 文档栈、dask/distributed、
 * pyarrow、llvmlite/numba、rasterio/fiona、eccodes/cfgrib、psycopg2/sqlalchemy、
 * bokeh、pygeohydro 等）。本清单是"逐个 import 尝试、缺谁补谁"得到的下界，
 * 装出来 433 MB，且 49 个 reader 模块全部可 import。
 *
 * 安装方式固定为 `pip install --no-deps <这些包>`：让 pip 自己解析会按
 * Requires-Dist 重新拉回那 870 MB。
 *
 * @module dsh-hydrosystem/env/lock
 */

/** @type {readonly string[]} */
export const LOCK_PACKAGES = Object.freeze([
  "aiobotocore==3.10.0",
  "aiofiles==25.1.0",
  "aiohappyeyeballs==2.7.1",
  "aiohttp-client-cache==0.15.0",
  "aiohttp==3.14.5",
  "aioitertools==0.13.0",
  "aiosignal==1.4.0",
  "annotated-doc==0.0.7",
  "annotated-types==0.8.0",
  "anyio==4.16.0",
  "aqua-fetch==1.1.0",
  "async-retriever==0.19.3",
  "attrs==26.1.0",
  "botocore==1.43.117",
  "cartopy==0.26.0",
  "certifi==2026.11.20",
  "cftime==1.6.6.1",
  "chardet==7.7.0",
  "charset-normalizer==3.5.3",
  "click==8.5.1",
  "codetiming==1.4.0",
  "contourpy==1.4.0",
  "cycler==0.12.1",
  "dataretrieval==1.4.0",
  "donfig==0.8.1.post1",
  "et-xmlfile==2.0.0",
  "flexcache==0.3",
  "flexparser==0.4",
  "fonttools==4.69.1",
  "frozenlist==1.8.0",
  "fsspec==2026.9.0",
  "geopandas==1.2.0",
  "google-crc32c==1.9.0",
  "griffelib==2.4.1",
  "h11==0.16.0",
  "h5py==3.14.0",
  "httpcore==1.0.9",
  "httpx==0.29.0",
  "hydrodataset==0.3.0",
  "hydrodatasource==0.3.0",
  "hydroerr==2.0.0",
  "hydrosignatures==0.19.3",
  "hydrotopo==0.1.2",
  "hydroutils==0.2.0",
  "idna==3.20",
  "intake==2.0.9",
  "jmespath==1.1.0",
  "joblib==1.6.0",
  "kerchunk==0.2.10",
  "kiwisolver==1.5.1",
  "lxml==6.2.1",
  "matplotlib==3.11.2",
  "mergedeep==1.3.4",
  "msgspec==0.23.0",
  "multidict==7.2.1",
  "narwhals==2.29.0",
  "netcdf4==1.7.5.1.post1",
  "networkx==3.7",
  "numcodecs==0.17.1",
  "numpy==2.5.5",
  "openpyxl==3.1.5",
  "orjson==3.13.0",
  "packaging==26.4",
  "pandas==2.3.3",
  "pillow==13.0.0",
  "pint-pandas==0.7.1",
  "pint-xarray==0.6.1",
  "pint==0.26.2",
  "platformdirs==4.14.9",
  "polars==1.30.0",
  "propcache==0.5.4",
  "pycares==5.2.1",
  "pydantic-core==2.50.5",
  "pydantic==2.14.4",
  "pyparsing==3.3.3",
  "pyproj==3.8.0",
  "pyshp==3.1.10",
  "python-dateutil==2.9.0.post0",
  "pytz==2026.6",
  "pywavelets==1.10.0",
  "pyyaml-env-tag==1.1",
  "pyyaml==6.0.4",
  "requests==2.34.2",
  "s3fs==2026.9.0",
  "scipy==1.18.1",
  "seaborn==0.13.2",
  "setuptools==84.2.1",
  "shapely==2.2.0",
  "shellingham==1.5.4",
  "six==1.17.0",
  "tqdm==4.70.1",
  "typer==0.29.3",
  "typing-extensions==4.16.0",
  "typing-inspection==0.4.5",
  "tzdata==2026.6",
  "tzfpy==2.1.2",
  "ujson==6.1.0",
  "url-normalize==4.0.0",
  "urllib3==2.8.0",
  "wrapt==2.5.2",
  "xarray==2025.10.0",
  "xlrd==2.0.2",
  "xyzservices==2026.9.1",
  "yarl==1.25.1",
  "zarr==3.4.2"
])

/** 关键 pin（文档与守卫用；值必须与上面的清单一致）。 */
export const KEY_PINS = Object.freeze({
  "pandas": "2.3.3",
  "numpy": "2.5.5",
  "xarray": "2025.10.0",
  "hydroutils": "0.2.0",
  "hydrodataset": "0.3.0",
  "hydrodatasource": "0.3.0",
  "aqua-fetch": "1.1.0",
  "polars": "1.30.0"
})
