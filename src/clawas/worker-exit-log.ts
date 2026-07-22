import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const WORKER_EXIT_LOG_NAME = 'worker-exits.jsonl'
export const WORKER_EXIT_LOG_ARCHIVE_NAME = `${WORKER_EXIT_LOG_NAME}.1`
export const MAX_WORKER_STDERR_CHARS = 64 * 1024
export const MAX_WORKER_EXIT_LOG_BYTES = 5 * 1024 * 1024

const appendQueues = new Map<string, Promise<void>>()

export interface WorkerExitDiagnostic {
  recordedAt: string
  workerId: string
  workerTitle: string
  cwd: string
  pid: number | undefined
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

export function appendWorkerStderrTail(current: string, addition: string): string {
  const combined = current + addition
  return combined.length <= MAX_WORKER_STDERR_CHARS
    ? combined
    : combined.slice(-MAX_WORKER_STDERR_CHARS)
}

export function getWorkerExitLogPath(controlPlaneRoot: string): string {
  return join(controlPlaneRoot, WORKER_EXIT_LOG_NAME)
}

export function getWorkerExitLogArchivePath(controlPlaneRoot: string): string {
  return join(controlPlaneRoot, WORKER_EXIT_LOG_ARCHIVE_NAME)
}

export async function appendWorkerExitDiagnostic(
  controlPlaneRoot: string,
  diagnostic: WorkerExitDiagnostic,
): Promise<void> {
  const logPath = getWorkerExitLogPath(controlPlaneRoot)
  const boundedDiagnostic = {
    ...diagnostic,
    stderr: appendWorkerStderrTail('', diagnostic.stderr),
  }
  const line = `${JSON.stringify(boundedDiagnostic)}\n`
  const previous = appendQueues.get(logPath) ?? Promise.resolve()
  const queued = previous
    .catch(() => {})
    .then(async () => {
      await mkdir(controlPlaneRoot, { recursive: true })
      const currentSize = await stat(logPath).then(
        (result) => result.size,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return 0
          throw error
        },
      )
      if (currentSize > 0 && currentSize + Buffer.byteLength(line) > MAX_WORKER_EXIT_LOG_BYTES) {
        await rename(logPath, getWorkerExitLogArchivePath(controlPlaneRoot))
      }
      await appendFile(logPath, line, { encoding: 'utf8', mode: 0o600 })
    })
  appendQueues.set(logPath, queued)
  try {
    await queued
  } finally {
    if (appendQueues.get(logPath) === queued) appendQueues.delete(logPath)
  }
}
