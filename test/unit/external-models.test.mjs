import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

import { createExternalModels } from '../../src/packages/hydromodel/external-models.js'
import { handleModelAction } from '../../src/packages/hydromodel/tools/model.logic.js'
import { createFakeIo } from '../support/fake-io.mjs'

test('静态检查不授权；试跑通过的模型才入库，版本标识必须匹配所审阅的文件', async () => {
  const io = createFakeIo()
  const config = { hydrosystemRoot: join('user', 'hydrology') }
  const calls = []
  const run = async (input) => {
    calls.push(input.op)
    if (input.op === 'probeExternalModel') {
      if (input.externalModel.source === 'fails') throw new Error('试跑失败')
      return { data: { steps: 12 } }
    }
    return { data: {
      id: 'example', name: 'Example', version: '1.0', summary: 'A daily model',
      parameters: [{ name: 'a', unit: 'mm', min: 1, max: 10 }], warmupSteps: 0,
      basinAreaRequired: false, source: input.files[0].text, manifest: 'manifest',
    } }
  }
  const store = createExternalModels({ config, io, run })
  const files = [{ name: 'example.py', text: 'first revision' }]
  const review = await store.inspect({ files })
  assert.match(review.modelRef, /^model:sha256:[0-9a-f]{64}$/)
  assert.equal(review.source, undefined)
  assert.deepEqual(calls, ['prepareExternalModel'])
  assert.deepEqual(await store.list(), [])
  await assert.rejects(store.get(review.modelRef), /尚未接入/)
  await assert.rejects(store.approve({ files, modelRef: review.modelRef }), /确认信任/)
  const editedFiles = [{ name: 'example.py', text: 'second revision' }]
  await assert.rejects(store.approve({ files: editedFiles, modelRef: review.modelRef, trusted: true }), /重新检查/)
  assert.ok(!calls.includes('probeExternalModel'))

  await Promise.all([1, 2].map(() => store.approve({ files, modelRef: review.modelRef, trusted: true })))
  assert.equal(calls.filter((name) => name === 'probeExternalModel').length, 1)
  const edited = await store.inspect({ files: editedFiles })
  await store.approve({ files: editedFiles, modelRef: edited.modelRef, trusted: true })
  assert.notEqual(edited.modelRef, review.modelRef)

  const reopened = createExternalModels({ config, io, run })
  assert.equal((await reopened.list()).length, 2)
  assert.equal((await reopened.get(review.modelRef)).source, 'first revision')
  const found = await handleModelAction({ action: 'describe', modelRef: edited.modelRef }, { externalModels: reopened })
  assert.equal(found.parameters[0].unit, 'mm')
  const listed = await handleModelAction({ action: 'list' }, { externalModels: reopened })
  assert.equal(listed.models.filter((entry) => entry.id === 'example').length, 2)

  const brokenFiles = [{ name: 'example.py', text: 'fails' }]
  const broken = await reopened.inspect({ files: brokenFiles })
  await assert.rejects(reopened.approve({ files: brokenFiles, modelRef: broken.modelRef, trusted: true }), /试跑失败/)
  assert.equal((await reopened.list()).length, 2)
  const [saved] = [...io.files.values()]
  const location = [...io.files.keys()][0]
  await io.fs.writeFile(location, JSON.stringify({ ...JSON.parse(saved), source: 'tampered' }))
  await assert.rejects(reopened.get(JSON.parse(saved).modelRef), /校验失败/)
})
