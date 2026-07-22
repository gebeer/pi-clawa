import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const WORKER_EXIT_LOG_NAME = 'worker-exits.jsonl'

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

export function getWorkerExitLogPath(controlPlaneRoot: string): string {
  return join(controlPlaneRoot, WORKER_EXIT_LOG_NAME)
}

export async function appendWorkerExitDiagnostic(
  controlPlaneRoot: string,
  diagnostic: WorkerExitDiagnostic,
): Promise<void> {
  await mkdir(controlPlaneRoot, { recursive: true })
  await appendFile(getWorkerExitLogPath(controlPlaneRoot), `${JSON.stringify(diagnostic)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
}
