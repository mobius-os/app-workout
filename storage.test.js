import test from 'node:test'
import assert from 'node:assert/strict'
import { saveWorkoutState } from './storage.js'

const state = { schemaVersion: 5, sessions: [], activeWorkout: { id: 'draft' } }

test('a permanent rejection fails the save without falling back to set', async () => {
  let writes = 0
  const refused = new Error('save refused')
  const store = {
    async durableWrite() { writes++; throw refused },
    async set() { return { synced: true } },
  }
  await assert.rejects(saveWorkoutState(store, state), refused)
  assert.equal(writes, 1)
})

test('an unavailable store is not a successful save', async () => {
  await assert.rejects(saveWorkoutState(undefined, state), /storage/i)
})

test('offline writes use the durable queue and older stores keep their existing writer', async () => {
  const writes = []
  const store = {
    async durableWrite(path, value) { writes.push(['queue', path, value]); return { durability: 'queued' } },
    async set(path, value) { writes.push(['legacy', path, value]) },
  }
  await saveWorkoutState(store, state)
  delete store.durableWrite
  await saveWorkoutState(store, state)
  assert.deepEqual(writes, [
    ['queue', 'workout_state.json', state],
    ['legacy', 'workout_state.json', state],
  ])
})
