import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { ClawasRpcChannel } from './rpc-channel.js'

const EPIPE_PATTERN = /EPIPE/
const DETACHED_PATTERN = /Worker coder is not running: exit code 1/

function createChannel(): ClawasRpcChannel {
  return new ClawasRpcChannel({
    workerId: 'coder',
    onEvent: () => undefined,
  })
}

function createProcess(stdin: Writable): ChildProcess {
  return {
    stdin,
    stdout: new PassThrough(),
  } as unknown as ChildProcess
}

test('broken worker stdin rejects the RPC request instead of emitting an uncaught EPIPE', async () => {
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      const error = Object.assign(new Error('write EPIPE'), {
        code: 'EPIPE',
        errno: -32,
        syscall: 'write',
      })
      callback(error)
    },
  })
  const process = createProcess(stdin)
  const channel = createChannel()
  channel.attach(process)

  await assert.rejects(() => channel.send(process, { type: 'get_state' }), EPIPE_PATTERN)
  await new Promise((resolve) => setImmediate(resolve))
})

test('pipe errors remain handled between process exit and stream close', () => {
  const stdin = new PassThrough()
  const process = createProcess(stdin)
  const channel = createChannel()
  channel.attach(process)
  channel.detachWithError('exit code 1')

  assert.equal(stdin.listenerCount('error'), 1)
  assert.equal(process.stdout?.listenerCount('error'), 1)
  assert.doesNotThrow(() => stdin.emit('error', new Error('late write EPIPE')))
  assert.doesNotThrow(() => process.stdout?.emit('error', new Error('late read failure')))

  channel.releaseProcessStreams()
  assert.equal(stdin.listenerCount('error'), 0)
  assert.equal(process.stdout?.listenerCount('error'), 0)
})

test('detached channels reject sends before touching worker stdin', async () => {
  let writes = 0
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      writes += 1
      callback()
    },
  })
  const process = createProcess(stdin)
  const channel = createChannel()
  channel.attach(process)
  channel.detachWithError('exit code 1')

  await assert.rejects(() => channel.send(process, { type: 'get_state' }), DETACHED_PATTERN)
  assert.equal(writes, 0)
})
