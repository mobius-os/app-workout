export const STATE_PATH = 'workout_state.json'

// Both synced and durably queued edits count as saved. A server refusal
// must reach the save queue instead of being acknowledged by legacy set().
export async function saveWorkoutState(store, state) {
  if (typeof store?.durableWrite === 'function') return store.durableWrite(STATE_PATH, state)
  if (typeof store?.set === 'function') return store.set(STATE_PATH, state)
  throw new Error('Workout storage is unavailable.')
}
