// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const task = {
  task: 'TM-001', title: 'Stats', total: 2, done: 1, blocked: 0, failed: 0, retries: 0, ms: 300_000,
  steps: [{ n: 1, title: 'Write it', status: 'done', ms: 300_000, retries: 0 }]
}

test('shows each task, and the error when tm fails', async () => {
  let answer: { tasks: (typeof task)[]; error?: string } = { tasks: [task] }
  const view = await mount(panel, { host: mockHost({ requests: { 'tasks.get': () => answer } }) })
  assert.ok(view.find({ text: 'TM-001 · Stats' }))

  answer = { tasks: [], error: 'tm: command not found' }
  await view.press({ text: 'Refresh' })
  assert.ok(view.find({ text: 'tm: command not found' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
