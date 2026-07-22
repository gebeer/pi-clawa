import type { ChildProcess } from 'node:child_process'
import type { AgentEvent } from '@earendil-works/pi-agent-core'
import { attachJsonlLineReader, serializeJsonLine } from './jsonl.js'
import { isAgentEvent, isRpcResponse } from './rpc-guards.js'
import type { ClawasRpcCommand, ClawasRpcCommandInput, ClawasRpcResponse } from './rpc-types.js'

type PendingRequest = {
  resolve: (response: ClawasRpcResponse) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

interface RpcChannelOptions {
  workerId: string
  onEvent: (event: AgentEvent) => void
}

/**
 * JSONL transport for the worker RPC process.
 * It owns stdout parsing and request/response bookkeeping so the worker wrapper
 * can stay focused on process lifecycle and typed commands.
 */
export class ClawasRpcChannel {
  private readonly pending = new Map<string, PendingRequest>()
  private stopReadingStdout: (() => void) | null = null
  private stopListeningForStdinErrors: (() => void) | null = null
  private stopListeningForStdoutErrors: (() => void) | null = null
  private detachedReason: string | null = 'not attached'
  private nextRequestId = 0
  private readonly options: RpcChannelOptions

  constructor(options: RpcChannelOptions) {
    this.options = options
  }

  attach(process: ChildProcess): void {
    this.releaseProcessStreams()
    if (!process.stdout) {
      throw new Error(`Worker ${this.options.workerId} has no stdout pipe`)
    }
    if (!process.stdin) {
      throw new Error(`Worker ${this.options.workerId} has no stdin pipe`)
    }

    this.detachedReason = null
    const stdout = process.stdout
    this.stopReadingStdout = attachJsonlLineReader(stdout, (line) => {
      this.handleStdoutLine(line)
    })
    const handleStdoutError = (error: Error) => {
      this.detachWithError(`stdout failed: ${error.message}`)
    }
    stdout.on('error', handleStdoutError)
    this.stopListeningForStdoutErrors = () => {
      stdout.off('error', handleStdoutError)
    }

    const stdin = process.stdin
    const handleStdinError = (error: Error) => {
      this.detachWithError(`stdin failed: ${error.message}`)
    }
    stdin.on('error', handleStdinError)
    this.stopListeningForStdinErrors = () => {
      stdin.off('error', handleStdinError)
    }
  }

  detachWithError(reason: string): void {
    this.detachedReason ??= reason
    this.stopReadingStdout?.()
    this.stopReadingStdout = null

    for (const requestId of this.pending.keys()) {
      this.rejectPending(
        requestId,
        new Error(
          `Worker ${this.options.workerId} exited before responding to ${requestId}: ${reason}`,
        ),
      )
    }
  }

  releaseProcessStreams(): void {
    this.stopReadingStdout?.()
    this.stopReadingStdout = null
    this.stopListeningForStdinErrors?.()
    this.stopListeningForStdinErrors = null
    this.stopListeningForStdoutErrors?.()
    this.stopListeningForStdoutErrors = null
  }

  async send(process: ChildProcess, command: ClawasRpcCommandInput): Promise<ClawasRpcResponse> {
    const stdin = process.stdin
    if (!stdin || this.detachedReason || stdin.destroyed || stdin.writableEnded) {
      const detail = this.detachedReason ? `: ${this.detachedReason}` : ''
      throw new Error(`Worker ${this.options.workerId} is not running${detail}`)
    }

    const id = `${this.options.workerId}-${this.nextRequestId++}`
    const request: ClawasRpcCommand = { ...command, id }

    return await new Promise<ClawasRpcResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.rejectPending(
          id,
          new Error(`Timed out waiting for ${command.type} on worker ${this.options.workerId}`),
        )
      }, 30_000)

      this.pending.set(id, { resolve, reject, timeout })
      try {
        stdin.write(serializeJsonLine(request), (error) => {
          if (!error) return
          this.rejectPending(
            id,
            new Error(
              `Failed to send ${command.type} to worker ${this.options.workerId}: ${error.message}`,
              { cause: error },
            ),
          )
        })
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error))
        this.rejectPending(
          id,
          new Error(`Failed to send ${command.type} to worker ${this.options.workerId}`, {
            cause,
          }),
        )
      }
    })
  }

  private rejectPending(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId)
    if (!pending) return

    this.pending.delete(requestId)
    clearTimeout(pending.timeout)
    pending.reject(error)
  }

  private handleStdoutLine(line: string): void {
    if (!line.trim()) {
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }

    if (isRpcResponse(parsed)) {
      if (!parsed.id) {
        return
      }

      const pending = this.pending.get(parsed.id)
      if (!pending) {
        return
      }

      this.pending.delete(parsed.id)
      clearTimeout(pending.timeout)
      if (parsed.success) {
        pending.resolve(parsed)
      } else {
        pending.reject(new Error(parsed.error ?? `RPC command failed: ${parsed.command}`))
      }
      return
    }

    if (isAgentEvent(parsed)) {
      this.options.onEvent(parsed)
    }
  }
}
