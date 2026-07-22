import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ClawasDaemon } from './daemon.js'
import { ClawasRpcWorker, type ClawasWorkerExit } from './rpc-worker.js'
import type { WorkerDefinition } from './types.js'

const WORKER_ID = 'reviewer'
const EXIT: ClawasWorkerExit = {
  pid: 123,
  code: 1,
  signal: null,
  stderr: 'worker failed',
}

type DaemonInternals = {
  workers: Map<string, ClawasRpcWorker>
  handleWorkerClose: (workerId: string, worker: ClawasRpcWorker, exit: ClawasWorkerExit) => void
}

function createDefinition(): WorkerDefinition {
  return {
    id: WORKER_ID,
    title: 'Reviewer',
    cwd: '.',
    enabled: true,
    autostart: false,
  }
}

function createWorker(root: string, definition: WorkerDefinition): ClawasRpcWorker {
  return new ClawasRpcWorker({
    definition,
    cwd: root,
    extensionPaths: [],
  })
}

async function readEventually(path: string): Promise<string> {
  let lastError: unknown
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  throw lastError
}

test('a replaced worker retains its own intentional close disposition', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-clawa-daemon-'))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  const definition = createDefinition()
  const daemon = new ClawasDaemon(root, { workers: [definition] }, () => {})
  const internals = daemon as unknown as DaemonInternals
  const stoppedWorker = createWorker(root, definition)
  const replacement = createWorker(root, definition)

  stoppedWorker.markIntentionalStop()
  internals.workers.set(WORKER_ID, replacement)
  internals.handleWorkerClose(WORKER_ID, stoppedWorker, EXIT)

  await new Promise((resolve) => setTimeout(resolve, 50))
  await assert.rejects(readFile(join(root, '.pi', 'clawas', 'worker-exits.jsonl'), 'utf8'), {
    code: 'ENOENT',
  })
  assert.equal(internals.workers.get(WORKER_ID), replacement)
})

test('an unexpected current-worker close persists diagnostics', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-clawa-daemon-'))
  t.after(async () => await rm(root, { recursive: true, force: true }))
  const definition = createDefinition()
  const daemon = new ClawasDaemon(root, { workers: [definition] }, () => {})
  const internals = daemon as unknown as DaemonInternals
  const worker = createWorker(root, definition)
  const logPath = join(root, '.pi', 'clawas', 'worker-exits.jsonl')

  internals.workers.set(WORKER_ID, worker)
  internals.handleWorkerClose(WORKER_ID, worker, EXIT)

  const records = (await readEventually(logPath)).trim().split('\n')
  assert.equal(records.length, 1)
  assert.equal(JSON.parse(records[0] ?? '{}').workerId, WORKER_ID)
  assert.equal(internals.workers.has(WORKER_ID), false)
})
