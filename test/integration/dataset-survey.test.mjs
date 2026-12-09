import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createArtifactStore } from '../../src/artifacts/store.js'
import { createNodeIo } from '../../src/bridge/node-io.js'
import { normalizeConfig } from '../../src/config.normalize.js'
import { writeDatasetRecord } from '../../src/data/registry.js'
import { makeDatasetInvoker } from '../../src/packages/hydrodataset/index.js'
import { createDatasetToolDefinition } from '../../src/packages/hydrodataset/tools/dataset.js'
import { createDatasetAudits } from '../../src/panel/dataset-audits.js'

const python = process.env.DSH_EXTERNAL_TEST_PYTHON

test('数据工具在无工作台时输出地图、文件清单及逐流域核查，面板复用相同程序', {
  skip: !python && '设置 DSH_EXTERNAL_TEST_PYTHON',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hydro-dataset-survey-'))
  try {
    const config = normalizeConfig({ hydrosystemRoot: join(root, 'assets'), dataRoot: join(root, 'data'),
      stateRoot: join(root, 'state'), cacheRoot: join(root, 'cache'), autoProvision: false })
    await mkdir(config.stateRoot, { recursive: true })
    await writeFile(join(config.stateRoot, 'runtime.json'), JSON.stringify({ schemaVersion: 1, venv: { python } }))
    const io = createNodeIo({ extraEnv: { PYTHONDONTWRITEBYTECODE: '1' } })
    const deps = { config, io, invoke: makeDatasetInvoker({ config, io }), artifacts: createArtifactStore({ config, io }) }
    const path = join(root, 'source')
    await mkdir(join(path, 'attributes'), { recursive: true })
    await mkdir(join(path, 'timeseries', '1D'), { recursive: true })
    const basins = ['B01', 'B02', 'B03', 'B04', 'B05', 'B06']
    await writeFile(join(path, 'attributes', 'attributes.csv'),
      'basin_id,longitude,latitude,area\n' + basins.map((id, i) => `${id},${110 + i},30,200`).join('\n'))
    await writeFile(join(path, 'timeseries', '1D_units_info.json'), JSON.stringify({
      precipitation: 'mm/d', potential_evapotranspiration: 'mm/h', streamflow: 'mm/d',
    }))
    const rows = Array.from({ length: 370 }, (_, i) => {
      const day = new Date(Date.UTC(2000, 0, 1 + i)).toISOString().slice(0, 10)
      return `${day},12,2,6`
    })
    for (const id of basins.slice(0, -1)) {
      const data = id === 'B02' ? rows.map((row, index) => index === 100 ? row.replace(/6$/, '-999') : row) : rows
      await writeFile(join(path, 'timeseries', '1D', id + '.csv'),
        'time,precipitation,potential_evapotranspiration,streamflow\n' + data.join('\n'))
    }
    await writeDatasetRecord(io, config.registryDir, { id: 'survey', path, kind: 'selfmade', reader: 'selfmade', timeUnits: ['1D'] })
    const tool = createDatasetToolDefinition(deps)
    const call = (action) => tool.execute({ action, dataset: 'survey' })
    assert.ok((await call('size')).result.bytes > 1000)
    const map = await call('basin_map')
    assert.equal(map.result.points, 6)
    const geojson = JSON.parse(await readFile(map.artifact.path, 'utf8'))
    assert.deepEqual(geojson.features[0].geometry, { type: 'Point', coordinates: [110, 30] })
    const integrity = await call('check_integrity')
    assert.equal(integrity.result.status, 'incomplete')
    assert.deepEqual(integrity.result.examples, ['timeseries/1D/B06.csv'])
    const usability = await call('check_usability')
    assert.equal(usability.result.total, 6)
    assert.deepEqual(usability.result.counts, { ready: 4, review: 1, blocked: 1 })
    const report = JSON.parse(await readFile(usability.artifact.path, 'utf8'))
    assert.equal(report.results.length, 6)
    assert.equal(report.results.find((row) => row.id === 'B02').missing.streamflow, 1)
    assert.equal(report.results.at(-1).reason, 'read')

    let release, received
    const wait = new Promise((resolve) => { release = resolve })
    const progress = new Promise((resolve) => { received = resolve })
    const audits = createDatasetAudits({ ...deps, invoke: async (script, params, options) => {
      const result = await deps.invoke(script, params, {
        ...options, onStderr(chunk) {
          options.onStderr(chunk)
          if (chunk.includes('"done": 6')) received()
        },
      })
      await wait
      return result
    } })
    try {
      assert.equal((await audits.start({ dataset: 'survey', kind: 'check_usability' })).status, 'running')
      await Promise.race([progress, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('没有收到核查进度')), 10_000)
        timer.unref()
      })])
      const current = (await audits.status('survey')).usability
      assert.deepEqual(current, { status: 'running', done: 6, total: 6 })
      release()
      const deadline = Date.now() + 5_000
      let finished
      do {
        finished = (await createDatasetAudits(deps).status('survey')).usability
        if (!finished) await new Promise((resolve) => setTimeout(resolve, 30))
      } while (!finished && Date.now() < deadline)
      assert.equal(finished?.status, 'done')
      assert.deepEqual(finished.result, report)
    } finally {
      release()
      audits.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
