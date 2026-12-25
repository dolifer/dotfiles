// Runs the worker against a stand-in tm.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('asks tm for the stats of the open tasks only', async () => {
  const bin = join(mkdtempSync(join(tmpdir(), 'tm-stats-')), 'tm')
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = list ]; then echo '[{"id":"TM-1","status":"active"},{"id":"TM-2","status":"done"}]'; else echo "{\\"task\\":\\"$2\\"}"; fi
`)
  chmodSync(bin, 0o755)
  process.env.TM_BIN = bin
  const worker = await mountWorker(main, { host: mockHost() })
  assert.deepEqual(await worker.request('tasks.get'), { tasks: [{ task: 'TM-1' }] })
  await worker.deactivate()
})
