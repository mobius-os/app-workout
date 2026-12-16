import assert from 'node:assert/strict'
import test from 'node:test'

import {
  exerciseGifUrl, exerciseThumbnailPath, fetchExerciseDetail, loadExerciseThumbnail, readCatalogCache,
  syncExerciseCatalog,
} from './catalog.js'

test('legacy catalogue caches remain readable and report completion honestly', async () => {
  const complete = await readCatalogCache({ get: async () => ({ version: 1, total: 1, exercises: [{ id: 'one' }] }) })
  const partial = await readCatalogCache({ get: async () => ({ version: 1, total: 2, exercises: [{ id: 'one' }] }) })

  assert.equal(complete.version, 2)
  assert.equal(complete.complete, true)
  assert.equal(partial.complete, false)
})

test('malformed catalogue caches are ignored', async () => {
  assert.equal(await readCatalogCache({ get: async () => ({ version: 2, exercises: null }) }), null)
  assert.equal(await readCatalogCache({ get: async () => { throw new Error('missing') } }), null)
})

test('thumbnail cache paths are stable and cannot escape their storage folder', () => {
  assert.equal(exerciseThumbnailPath('EIeI8Vf'), 'exercise_thumbnails/EIeI8Vf.json')
  assert.equal(exerciseThumbnailPath('../custom movement'), 'exercise_thumbnails/___custom_movement.json')
})

test('only owned ExerciseDB media resolves to a progressive thumbnail source', () => {
  assert.equal(exerciseGifUrl({ id: 'EIeI8Vf', source: 'exercisedb-v1' }), 'https://static.exercisedb.dev/media/EIeI8Vf.gif')
  assert.equal(exerciseGifUrl({ id: 'official', gifUrl: 'https://static.exercisedb.dev/media/official.gif' }), 'https://static.exercisedb.dev/media/official.gif')
  assert.equal(exerciseGifUrl({ id: 'custom', gifUrl: 'https://example.test/custom.gif' }), null)
  assert.equal(exerciseGifUrl({ id: 'custom', gifUrl: 'not a URL' }), null)
  assert.equal(exerciseGifUrl({ id: 'custom' }), null)
})

test('broken official thumbnail media is negatively cached instead of retried on every row mount', async (t) => {
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    return { ok: false, status: 404 }
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const writes = []
  const store = {
    get: async () => null,
    set: async (path, value) => writes.push({ path, value }),
  }
  const exercise = { id: 'known-broken-media', source: 'exercisedb-v1' }
  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise }), null)
  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise }), null)
  assert.equal(fetches, 1)
  assert.equal(writes[0].path, 'exercise_thumbnails/known-broken-media.json')
  assert.equal(writes[0].value.unavailable, true)
  assert.ok(Date.parse(writes[0].value.retryAfter) > Date.parse(writes[0].value.checkedAt))
  assert.ok(Date.parse(writes[0].value.retryAfter) - Date.parse(writes[0].value.checkedAt) > 6 * 24 * 60 * 60 * 1000)

  const cachedExercise = { id: 'cached-broken-media', source: 'exercisedb-v1' }
  assert.equal(await loadExerciseThumbnail({
    token: 'test',
    exercise: cachedExercise,
    store: { get: async () => writes[0].value, set: async () => assert.fail('fresh negative cache should not be rewritten') },
  }), null)
  assert.equal(fetches, 1)
})

test('temporary thumbnail failures retry soon and expire from the in-memory cache', async (t) => {
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const originalNow = Date.now
  let now = Date.UTC(2026, 7, 25)
  let fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    return { ok: false, status: 503 }
  }
  globalThis.setTimeout = (callback) => { callback(); return 1 }
  globalThis.clearTimeout = () => {}
  Date.now = () => now
  t.after(() => {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    Date.now = originalNow
  })

  const writes = []
  const store = {
    get: async () => null,
    set: async (path, value) => writes.push({ path, value }),
  }
  const exercise = { id: 'temporary-media-outage', source: 'exercisedb-v1' }
  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise }), null)
  assert.equal(fetches, 3)
  assert.equal(Date.parse(writes[0].value.retryAfter) - now, 5 * 60 * 1000)

  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise }), null)
  assert.equal(fetches, 3)

  now += (5 * 60 * 1000) + 1
  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise }), null)
  assert.equal(fetches, 6)

  globalThis.fetch = async () => {
    fetches += 1
    throw new TypeError('offline')
  }
  const offlineExercise = { id: 'temporary-network-outage', source: 'exercisedb-v1' }
  assert.equal(await loadExerciseThumbnail({ token: 'test', store, exercise: offlineExercise }), null)
  assert.equal(fetches, 9)
  assert.equal(Date.parse(writes.at(-1).value.retryAfter) - now, 5 * 60 * 1000)
})

test('aborted ExerciseDB work remains aborted instead of falling through recovery', async (t) => {
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async () => {
    fetches += 1
    return { ok: false, status: 503 }
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(syncExerciseCatalog({
    token: 'test',
    store: null,
    seed: null,
    signal: controller.signal,
  }), { name: 'AbortError' })
  assert.equal(fetches, 1)

  globalThis.fetch = async () => { throw new DOMException('stopped', 'AbortError') }
  await assert.rejects(fetchExerciseDetail('test', {
    id: 'exercise',
    source: 'exercisedb-v1',
  }, controller.signal), { name: 'AbortError' })
})

function catalogResponse(t, data) {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => data }))
}

test('a failed response inside HTTP 200 must not cache an empty complete catalogue', async t => {
  catalogResponse(t, { success: false })
  const writes = []
  await assert.rejects(syncExerciseCatalog({ store: { set: async (_, doc) => writes.push(doc) } }))
  assert.deepEqual(writes, [])
})

for (const [label, payload] of [
  ['an empty intermediate page', { data: [], meta: { hasNextPage: true, nextCursor: 'later' } }],
  ['a false empty end before the reported total', { data: [], meta: { total: 3, hasNextPage: false } }],
  ['a missing next cursor', { data: [{ exerciseId: 'two' }], meta: { hasNextPage: true } }],
  ['a repeated cursor', { data: [{ exerciseId: 'two' }], meta: { hasNextPage: true, nextCursor: 'next' } }],
  ['a missing exercise ID', { data: [{ name: 'unknown' }], meta: { hasNextPage: false } }],
]) {
  test(label + ' leaves the last good checkpoint resumable', async t => {
    catalogResponse(t, payload)
    const seed = { nextCursor: 'next', total: 3, exercises: [{ id: 'one', name: 'One' }] }
    const writes = []
    const result = await syncExerciseCatalog({ seed, store: { set: async (_, doc) => writes.push(doc) } })
    assert.equal(result.complete, false)
    assert.equal(result.interrupted, true)
    assert.equal(result.nextCursor, seed.nextCursor)
    assert.deepEqual(result.exercises, seed.exercises)
    assert.deepEqual(writes, [result])
    assert.equal(globalThis.fetch.mock.callCount(), 1)
  })
}

test('a valid final page completes the resumed catalogue', async t => {
  catalogResponse(t, {
    data: [{ exerciseId: 'two', name: 'two' }],
    meta: { hasNextPage: false, total: 2 },
  })
  const seed = { nextCursor: 'next', total: 2, exercises: [{ id: 'one', name: 'One' }] }
  const result = await syncExerciseCatalog({ seed })
  assert.equal(result.complete, true)
  assert.equal(result.nextCursor, null)
  assert.deepEqual(result.exercises.map(item => item.id), ['one', 'two'])
})

test('sync follows a valid cursor once and commits both pages together', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const target = new URL(new URL(url, 'https://example.invalid').searchParams.get('url'))
    const after = target.searchParams.get('after')
    calls.push(after)
    return { ok: true, json: async () => ({
      data: [{ exerciseId: after ? 'two' : 'one', name: after ? 'two' : 'one' }],
      meta: { total: 2, hasNextPage: !after, nextCursor: after ? null : 'a+b' },
    }) }
  })
  const writes = []
  const result = await syncExerciseCatalog({ store: { set: async (_, doc) => writes.push(doc) } })
  assert.deepEqual(calls, [null, 'a+b'])
  assert.deepEqual(writes, [result])
  assert.equal(result.complete, true)
  assert.deepEqual(result.exercises.map(item => item.id), ['one', 'two'])
})
