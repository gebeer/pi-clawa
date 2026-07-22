import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendWorkerExitDiagnostic,
  appendWorkerStderrTail,
  getWorkerExitLogArchivePath,
  getWorkerExitLogPath,
  MAX_WORKER_EXIT_LOG_BYTES,
  MAX_WORKER_STDERR_CHARS,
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

test('worker stderr capture retains only the bounded tail', () => {
  const captured = appendWorkerStderrTail(
    'discarded prefix',
    `-${'x'.repeat(MAX_WORKER_STDERR_CHARS)}-useful tail`,
  )

  assert.equal(captured.length, MAX_WORKER_STDERR_CHARS)
  assert.equal(captured.endsWith('useful tail'), true)
  assert.equal(captured.includes('discarded prefix'), false)
})

test('worker exit diagnostics append as durable JSONL records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clawa-worker-exits-'))
  try {
    await Promise.all([
      appendWorkerExitDiagnostic(root, diagnostic('coder', 'provider failed')),
      appendWorkerExitDiagnostic(root, diagnostic('reviewer', 'write EPIPE')),
    ])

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

test('worker exit diagnostics rotate before exceeding the active log cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clawa-worker-exits-'))
  const logPath = getWorkerExitLogPath(root)
  try {
    const previousLog = 'x'.repeat(MAX_WORKER_EXIT_LOG_BYTES - 10)
    await writeFile(logPath, previousLog, { mode: 0o600 })
    await appendWorkerExitDiagnostic(root, diagnostic('coder', 'latest failure'))

    assert.equal(await readFile(getWorkerExitLogArchivePath(root), 'utf8'), previousLog)
    const current = JSON.parse((await readFile(logPath, 'utf8')).trim()) as WorkerExitDiagnostic
    assert.deepEqual(current, diagnostic('coder', 'latest failure'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
