import { type ChildProcess, spawn } from 'node:child_process'
import type { AgentEvent } from '@earendil-works/pi-agent-core'
import { ClawasRpcChannel } from './rpc-channel.js'
import type { ClawasRpcCommandInput, ClawasRpcSessionState } from './rpc-types.js'
import type { WorkerDefinition } from './types.js'
import { appendWorkerStderrTail } from './worker-exit-log.js'
import { getWorkerSocketAlias } from './worker-identity.js'

interface WorkerProcessOptions {
  definition: WorkerDefinition
  cwd: string
  extensionPaths: string[]
  reportSessionId?: string | undefined
  sessionFile?: string | undefined
}

export interface ClawasWorkerExit {
  pid: number | undefined
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}

function buildWorkerProcessArgs(options: WorkerProcessOptions): string[] {
  const args = ['--mode', 'rpc']

  if (options.sessionFile) {
    args.push('--session', options.sessionFile)
  } else {
    args.push('-c')
  }

  for (const extensionPath of options.extensionPaths) {
    args.push('--extension', extensionPath)
  }
  if (options.definition.model) {
    args.push('--model', options.definition.model)
  }
  if (options.definition.thinking) {
    args.push('--thinking', options.definition.thinking)
  }

  return args
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function buildWorkerEnvironment(options: WorkerProcessOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SKIP_VERSION_CHECK: '1',
    PI_CLAWAS_ROLE: 'worker',
    PI_CLAW_PROJECT_ROOT: process.env['PI_CLAW_PROJECT_ROOT'],
    PI_CWD: process.env['PI_CLAW_PROJECT_ROOT'],
    PI_CLAWAS_CONTROL_SOCKET_ROOT: process.env['PI_CLAWAS_CONTROL_SOCKET_ROOT'],
    PI_CLAWAS_WORKER_ID: options.definition.id,
    PI_CLAWAS_WORKER_TITLE: options.definition.title,
    PI_CLAWAS_SOCKET_ALIAS: getWorkerSocketAlias(options.definition),
  }
  if (options.reportSessionId) {
    env['PI_CLAWAS_REPORT_SESSION_ID'] = options.reportSessionId
  }
  if (options.definition.discordEnabled) {
    env['PI_CLAWAS_DISCORD_ENABLED'] = '1'
  }
  if (options.definition.reportMode) {
    env['PI_CLAWAS_REPORT_MODE'] = options.definition.reportMode
  }
  return env
}

/**
 * Small RPC wrapper around a single `pi -c --mode rpc` worker process.
 * The daemon should not need to care about JSONL framing or request bookkeeping.
 */
export class ClawasRpcWorker {
  readonly definition: WorkerDefinition
  readonly cwd: string
  readonly extensionPaths: string[]

  private process: ChildProcess | null = null
  private channelProcess: ChildProcess | null = null
  private readonly eventListeners = new Set<(event: AgentEvent) => void>()
  private readonly closeListeners = new Set<(exit: ClawasWorkerExit) => void>()
  private readonly channel: ClawasRpcChannel
  private readonly reportSessionId?: string | undefined
  private readonly sessionFile?: string | undefined
  private stderr = ''
  private stopRequested = false

  constructor(options: WorkerProcessOptions) {
    this.definition = options.definition
    this.cwd = options.cwd
    this.extensionPaths = options.extensionPaths
    this.reportSessionId = options.reportSessionId
    this.sessionFile = options.sessionFile
    this.channel = new ClawasRpcChannel({
      workerId: this.definition.id,
      onEvent: (event) => {
        for (const listener of this.eventListeners) {
          listener(event)
        }
      },
    })
  }

  get pid(): number | undefined {
    return this.process?.pid
  }

  get isStopRequested(): boolean {
    return this.stopRequested
  }

  markIntentionalStop(): void {
    this.stopRequested = true
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onClose(listener: (exit: ClawasWorkerExit) => void): () => void {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  async start(): Promise<void> {
    if (this.process) {
      return
    }

    const options: WorkerProcessOptions = {
      definition: this.definition,
      cwd: this.cwd,
      extensionPaths: this.extensionPaths,
      reportSessionId: this.reportSessionId,
      sessionFile: this.sessionFile,
    }
    this.stderr = ''
    this.stopRequested = false
    const child = spawn('pi', buildWorkerProcessArgs(options), {
      cwd: this.cwd,
      env: buildWorkerEnvironment(options),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.process = child

    child.stderr?.on('data', (chunk) => {
      this.stderr = appendWorkerStderrTail(this.stderr, chunk.toString())
    })
    child.on('error', (error) => {
      this.stderr = appendWorkerStderrTail(
        this.stderr,
        `${this.stderr ? '\n' : ''}worker process error: ${error.stack ?? error.message}`,
      )
      this.markProcessExited(child, `process error: ${error.message}`)
    })
    this.channel.attach(child)
    this.channelProcess = child
    child.on('exit', (code, signal) => {
      this.markProcessExited(child, this.formatExitReason(code, signal))
    })
    child.on('close', (code, signal) => {
      this.markProcessExited(child, this.formatExitReason(code, signal))
      if (this.channelProcess === child) {
        this.channelProcess = null
        this.channel.releaseProcessStreams()
      }
      const exit: ClawasWorkerExit = {
        pid: child.pid,
        code,
        signal,
        stderr: this.stderr,
      }
      for (const listener of this.closeListeners) {
        listener(exit)
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 150))
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Worker ${this.definition.id} exited immediately: ${this.formatExitReason(child.exitCode, child.signalCode)}`,
      )
    }
  }

  async stop(): Promise<void> {
    const child = this.process
    if (!child) {
      return
    }

    const abortAttempt = this.channel.send(child, { type: 'abort' }).catch(() => {})
    await Promise.race([abortAttempt, wait(500)])

    if (child.exitCode !== null || child.signalCode !== null) {
      return
    }
    child.kill('SIGTERM')

    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, 1_000)

      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }

  async prompt(message: string): Promise<void> {
    await this.send({ type: 'prompt', message })
  }

  async steer(message: string): Promise<void> {
    await this.send({ type: 'steer', message })
  }

  async followUp(message: string): Promise<void> {
    await this.send({ type: 'follow_up', message })
  }

  async abort(): Promise<void> {
    await this.send({ type: 'abort' })
  }

  async getState(): Promise<ClawasRpcSessionState> {
    const response = await this.send({ type: 'get_state' })
    return response.data as ClawasRpcSessionState
  }

  async getLastAssistantText(): Promise<string | null> {
    const response = await this.send({ type: 'get_last_assistant_text' })
    const data = response.data as { text: string | null }
    return data.text
  }

  async setSessionName(name: string): Promise<void> {
    await this.send({ type: 'set_session_name', name })
  }

  private async send(command: ClawasRpcCommandInput) {
    if (!this.process) {
      throw new Error(`Worker ${this.definition.id} is not running`)
    }
    return await this.channel.send(this.process, command)
  }

  private markProcessExited(child: ChildProcess, reason: string): void {
    if (this.process !== child) return

    this.process = null
    this.channel.detachWithError(reason)
  }

  private formatExitReason(code: number | null, signal: NodeJS.Signals | null): string {
    if (signal) return `signal ${signal}`
    return `exit code ${code ?? 'unknown'}`
  }
}
