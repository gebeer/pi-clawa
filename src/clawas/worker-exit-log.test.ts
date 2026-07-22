import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendWorkerExitDiagnostic,
  getWorkerExitLogPath,
  type WorkerExitDiagnostic,
} from './worker-exit-log.js'

function diagnostic(workerId: string, stderr: string): WorkerExitDiagnostic {
  return {
    recordedAt: '2026-07-22T18:45:00.000Z',
    workerId,
    workerTitle: 'Forge',
    cwd: `/tmp/${workerId}`,
    pid: 1234,
    code: 1,
    signal: null,
    stderr,
  }
}

test('worker exit diagnostics append as durable JSONL records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clawa-worker-exits-'))
  try {
    await appendWorkerExitDiagnostic(root, diagnostic('coder', 'provider failed'))
    await appendWorkerExitDiagnostic(root, diagnostic('reviewer', 'write EPIPE'))

    const records = (await readFile(getWorkerExitLogPath(root), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as WorkerExitDiagnostic)

    assert.deepEqual(records, [
      diagnostic('coder', 'provider failed'),
      diagnostic('reviewer', 'write EPIPE'),
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
