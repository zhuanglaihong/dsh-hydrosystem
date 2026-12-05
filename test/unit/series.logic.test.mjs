// @ts-check
/**
 * `hydro_series` 纯逻辑单测（specs/12 TC-12-11…20）。
 *
 * 这里用**真实临时目录 + 真实产物库**（`createArtifactStore`）+ 假 Python：
 * 因为 series 的核心行为是"落产物 + 同参数复用"，用假 store 测不出槽位与 content-key
 * 的真实行为（P8-1 就吃过"假 io 全绿、真机崩"的亏）。
 */

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import { createSeriesHarness, makeDataset } from '../support/series-harness.mjs'
import {
  SERIES_ACTIONS,
  SERIES_CONCURRENCY,
  handleSeriesAction,
} from '../../src/packages/hydrodataset/tools/series.logic.js'

/** 每个用例自己一套夹具，用例间互不影响（产物库也是各自独立的）。 */
const HARNESSES = []

/**
 * 建夹具并把它记下来（`after` 统一清理）。
 *
 * @param {Record<string, unknown>} [overrides] 覆盖 config 字段。
 * @param {{emptyFiles?: boolean}} [options]
 * @returns {Promise<any>} `deps`
 */
async function setup(overrides = {}, options = {}) {
  const harness = await createSeriesHarness({ overrides, ...options })
  HARNESSES.push(harness)
  return harness.deps
}

/** 最近一次 `setup()` 的夹具（`makeDataset` 要它的 root）。 */
let CURRENT = /** @type {any} */ (null)

async function setupTracked(overrides = {}, options = {}) {
  const deps = await setup(overrides, options)
  CURRENT = HARNESSES[HARNESSES.length - 1]
  return deps
}

/**
 * 建登记表（数据文件本身不需要存在，Python 是假的）。
 *
 * @param {string} id
 * @param {{timeUnits?: string[]|null, reader?: string}} [options]
 * @returns {Promise<string>}
 */
function registerDataset(id, options) {
  return makeDataset(CURRENT.root, id, options)
}

after(async () => {
  await Promise.all(HARNESSES.map((harness) => harness.cleanup()))
})

/**
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} [overrides]
 * @returns {Promise<any>}
 */
async function run(args, overrides = {}) {
  const deps = await setupTracked(overrides)
  return handleSeriesAction(args, deps)
}

describe('hydro_series：action 契约（TC-12-11）', () => {
  it('六个 action 齐全，且全部串行（都要写产物）', () => {
    assert.deepEqual(
      [...SERIES_ACTIONS],
      ['read_ts', 'read_multi', 'read_forecast', 'read_station_ts', 'read_grdc', 'read_rsvr_inflow'],
    )
    for (const action of SERIES_ACTIONS) {
      assert.equal(SERIES_CONCURRENCY[action], false, `${action} 不应标并发安全`)
    }
  })

  it('未知 action → INVALID_INPUT', async () => {
    await assert.rejects(run({ action: 'nope', dataset: 'x' }), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.match(error.details.hint, /read_ts/)
      return true
    })
  })

  it('未登记的数据集 → INVALID_INPUT 并指向 register_local', async () => {
    await assert.rejects(
      run({ action: 'read_ts', dataset: 'ghost' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.details.hint, /register_local/)
        // 参数名必须是 id（register_local 的真实参数），不能写成 dataset
        assert.match(error.details.hint, /id:"/)
        assert.doesNotMatch(error.details.hint, /register_local", dataset:/)
        return true
      },
    )
  })
})

describe('hydro_series：必填参数（TC-12-13/14）', () => {
  it('缺 timeRange → INVALID_INPUT，且说明上游 t_range=None 会 TypeError', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-basic')
    await assert.rejects(
      handleSeriesAction(
        { action: 'read_ts', dataset: 'ds-basic', gageIds: ['b1'], variables: ['flow'] },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /timeRange/)
        assert.match(error.details.hint, /TypeError/)
        return true
      },
    )
    assert.equal(deps.requests.length, 0, '参数错误不得付出一次子进程')
  })

  it('gageIds 空数组 → INVALID_INPUT（不存在"空=全部"）', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-basic')
    await assert.rejects(
      handleSeriesAction(
        { action: 'read_ts', dataset: 'ds-basic', gageIds: [], variables: ['flow'], timeRange: ['2024-01-01', '2024-01-02'] },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.details.hint, /object_ids/)
        return true
      },
    )
    assert.equal(deps.requests.length, 0)
  })

  it('read_station_ts 缺 stationIds（只给 gageIds）→ INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-station', { reader: 'station' })
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_station_ts',
          dataset: 'ds-station',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /stationIds/)
        return true
      },
    )
  })

  it('缺 variables → INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-basic')
    await assert.rejects(
      handleSeriesAction(
        { action: 'read_ts', dataset: 'ds-basic', gageIds: ['b1'], timeRange: ['2024-01-01', '2024-01-02'] },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /variables/)
        return true
      },
    )
  })

  it('timeRange 反向 → INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-basic')
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-basic',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-02-01', '2024-01-01'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /起点晚于终点/)
        return true
      },
    )
  })

  it('timeRange 非日期 → INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-basic')
    await assert.rejects(
      handleSeriesAction(
        { action: 'read_ts', dataset: 'ds-basic', gageIds: ['b1'], variables: ['flow'], timeRange: ['2024/01/01', '2024-02-01'] },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /YYYY-MM-DD/)
        return true
      },
    )
  })
})

describe('hydro_series：timeUnit 解析（TC-12-15）', () => {
  it('单步长自动取', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-1d', { timeUnits: ['1D'] })
    const result = await handleSeriesAction(
      {
        action: 'read_ts',
        dataset: 'ds-1d',
        gageIds: ['b1'],
        variables: ['flow'],
        timeRange: ['2024-01-01', '2024-01-02'],
      },
      deps,
    )
    assert.equal(deps.requests[0].params.timeUnit, '1D')
    assert.equal(result.timeUnit, '1D')
  })

  it('多步长且未显式指定 → INVALID_INPUT 并列出可用值', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-multi', { timeUnits: ['1h', '1D'] })
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-multi',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /1D \/ 1h/)
        assert.match(error.details.hint, /timeUnit/)
        return true
      },
    )
  })

  it('显式 timeUnit 大小写不符（1d）→ INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-1d2', { timeUnits: ['1D'] })
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-1d2',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
          timeUnit: '1d',
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        return true
      },
    )
  })
})

describe('hydro_series：规模守卫（TC-12-16）', () => {
  it('对象×步数×变量 超过 maxSeriesCells → INVALID_INPUT，报出实际乘积', async () => {
    const deps = await setupTracked({ maxSeriesCells: 100 })
    await registerDataset('ds-big')
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-big',
          gageIds: ['b1', 'b2', 'b3'],
          variables: ['flow', 'precip'],
          timeRange: ['2024-01-01', '2024-12-31'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /3 个对象 × 366 步 × 2 个变量 = 2196/)
        assert.equal(error.details.cells, 2196)
        assert.equal(error.details.limit, 100)
        return true
      },
    )
    assert.equal(deps.requests.length, 0, '超规模不得起子进程')
  })

  it('1h 步长按小时折算步数', async () => {
    const deps = await setupTracked({ maxSeriesCells: 100 })
    await registerDataset('ds-hourly', { timeUnits: ['1h'] })
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-hourly',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-10'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.details.cells, 240)
        return true
      },
    )
  })
})

describe('hydro_series：落产物与复用（TC-12-12）', () => {
  it('首次调用落 data.csv，返回 summary 与 artifacts', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-ok')
    const result = await handleSeriesAction(
      {
        action: 'read_ts',
        dataset: 'ds-ok',
        gageIds: ['b1'],
        variables: ['flow'],
        timeRange: ['2024-01-01', '2024-01-02'],
      },
      deps,
    )
    assert.equal(result.reused, false)
    assert.equal(result.action, 'read_ts')
    assert.equal(result.dataset, 'ds-ok')
    assert.equal(result.summary.objects, 1)
    assert.equal(result.summary.timeSteps, 2)
    assert.deepEqual(result.summary.variables[0], {
      name: 'flow',
      unit: 'mm/d',
      min: 1.5,
      max: 2.5,
      missingPct: 0,
    })
    assert.equal(result.artifacts.length, 1)
    assert.equal(result.artifacts[0].class, 'series')
    assert.equal(result.artifacts[0].kind, 'read-ts')
    assert.match(result.artifacts[0].path, /[\\/]series[\\/]read-ts-[0-9a-f]{8}[\\/]data\.csv$/)
    assert.equal(deps.requests.length, 1)
  })

  it('同参数再调 → 命中复用，不再起 Python', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-reuse')
    const args = {
      action: 'read_ts',
      dataset: 'ds-reuse',
      gageIds: ['b1'],
      variables: ['flow'],
      timeRange: ['2024-01-01', '2024-01-02'],
    }
    const first = await handleSeriesAction(args, deps)
    const second = await handleSeriesAction(args, deps)
    assert.equal(first.reused, false)
    assert.equal(second.reused, true)
    assert.equal(deps.requests.length, 1, '复用命中不得再跑 Python')
    assert.equal(second.artifactId, first.artifactId)
    assert.equal(second.artifacts.length, 1)
  })

  it('TC-12-32 空结果产物不得被复用（否则"数据不存在"永久伪装成"0 行"）', async () => {
    const deps = await setupTracked({}, { summary: { objects: 0, timeSteps: 0, timeRange: null } })
    await registerDataset('ds-empty-reuse')
    const args = {
      action: 'read_ts',
      dataset: 'ds-empty-reuse',
      gageIds: ['b1'],
      variables: ['flow'],
      timeRange: ['2015-01-01', '2016-12-31'],
    }
    const first = await handleSeriesAction(args, deps)
    assert.equal(first.reused, false)
    const second = await handleSeriesAction(args, deps)
    assert.equal(
      second.reused,
      false,
      '空产物（timeSteps/objects 为 0）即使内容键相同也不能复用：会一直返回"读到 0 行"',
    )
    assert.equal(deps.requests.length, 2, '必须重新问一次 Python，让它给出真正的空原因')
  })

  it('force:true → 重跑并覆盖同一槽位', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-force')
    const args = {
      action: 'read_ts',
      dataset: 'ds-force',
      gageIds: ['b1'],
      variables: ['flow'],
      timeRange: ['2024-01-01', '2024-01-02'],
    }
    await handleSeriesAction(args, deps)
    const forced = await handleSeriesAction({ ...args, force: true }, deps)
    assert.equal(forced.reused, false)
    assert.equal(deps.requests.length, 2)
  })

  it('reuse:false → 不查复用', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-noreuse')
    const args = {
      action: 'read_ts',
      dataset: 'ds-noreuse',
      gageIds: ['b1'],
      variables: ['flow'],
      timeRange: ['2024-01-01', '2024-01-02'],
    }
    await handleSeriesAction(args, deps)
    const again = await handleSeriesAction({ ...args, reuse: false }, deps)
    assert.equal(again.reused, false)
    assert.equal(deps.requests.length, 2)
  })

  it('上游没返回 files → UPSTREAM_ERROR 并提示检查 timeRange', async () => {
    const deps = await setupTracked({}, { emptyFiles: true })
    await registerDataset('ds-empty')
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-empty',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['1990-01-01', '1990-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_ERROR')
        assert.match(error.details.hint, /timeRange/)
        return true
      },
    )
  })
})

describe('hydro_series：read_multi 与 read_rsvr_inflow', () => {
  it('read_multi 必须给 datasets；请求体带每数据集 reader/uri', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-a')
    await registerDataset('ds-b')
    const result = await handleSeriesAction(
      {
        action: 'read_multi',
        datasets: ['ds-a', 'ds-b'],
        gageIds: ['b1'],
        variables: ['flow'],
        timeRange: ['2024-01-01', '2024-01-02'],
      },
      deps,
    )
    const sent = deps.requests[0].params
    assert.equal(sent.op, 'series_read_multi')
    assert.deepEqual(sent.datasets.map((/** @type {any} */ d) => d.id), ['ds-a', 'ds-b'])
    assert.equal(sent.datasets[0].reader, 'selfmade')
    assert.deepEqual(result.datasets, ['ds-a', 'ds-b'])
  })

  it('read_multi 缺 datasets → INVALID_INPUT', async () => {
    const deps = await setupTracked()
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_multi',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /datasets/)
        return true
      },
    )
  })

  it('read_rsvr_inflow 不需要 timeRange / variables / id 列表', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-rsvr', { reader: 'rsvrinflow' })
    const result = await handleSeriesAction(
      { action: 'read_rsvr_inflow', dataset: 'ds-rsvr' },
      deps,
    )
    const sent = deps.requests[0].params
    assert.equal(sent.action, 'read_rsvr_inflow')
    assert.equal('timeRange' in sent, false)
    assert.equal('gageIds' in sent, false)
    assert.equal(result.action, 'read_rsvr_inflow')
  })

  it('read_rsvr_inflow 的 basins 会下发到 Python', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-rsvr2', { reader: 'rsvrinflow' })
    await handleSeriesAction(
      { action: 'read_rsvr_inflow', dataset: 'ds-rsvr2', basins: ['r1', 'r2'] },
      deps,
    )
    assert.deepEqual(deps.requests[0].params.basins, ['r1', 'r2'])
  })
})

describe('hydro_series：接线守卫', () => {
  it('没有 artifacts → INTERNAL（接线问题，不是用户错误）', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-nowire')
    deps.artifacts = undefined
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-nowire',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'INTERNAL')
        return true
      },
    )
  })

  it('没有 invoke → ENV_NOT_READY', async () => {
    const deps = await setupTracked()
    await registerDataset('ds-noinvoke')
    deps.invoke = undefined
    await assert.rejects(
      handleSeriesAction(
        {
          action: 'read_ts',
          dataset: 'ds-noinvoke',
          gageIds: ['b1'],
          variables: ['flow'],
          timeRange: ['2024-01-01', '2024-01-02'],
        },
        deps,
      ),
      (error) => {
        assert.equal(error.code, 'ENV_NOT_READY')
        assert.match(error.details.hint, /ensure/)
        return true
      },
    )
  })
})