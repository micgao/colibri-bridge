#!/usr/bin/env node
// Colibri bridge, step 3: replay one real wake through letta-acp and log what
// the resident would say. Nothing is posted anywhere.
//
//   PROBE_AGENT_ID=agent-… REPLAY_PROMPT_FILE=/path/prompt.txt node acp-replay.mjs [--bin PATH]
//
// Adapted from letta-acp's scripts/probe.mjs (same ACP client plumbing).
// Differences from the probe: the prompt comes from a file, and permission
// requests are answered "cancelled" — a bridge has nobody to ask, and
// letta-acp counts unanswered/dismissed approvals as denied. That models the
// bridge's v1 read-only default exactly. Each run is a new (scratch)
// conversation. The app-server token is read by letta-acp itself from
// LETTA_APP_SERVER_TOKEN_FILE; this script never sees it.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const bin = option('--bin', '/srv/goodfellow/repos/nixcfg/result/bin/letta-acp')
const agentId = process.env.PROBE_AGENT_ID ?? process.env.LETTA_AGENT_ID
if (!agentId) {
  console.error('set PROBE_AGENT_ID to the resident to replay to')
  process.exit(1)
}
const text = readFileSync(process.env.REPLAY_PROMPT_FILE, 'utf8')

const adapter = spawn(bin, [], {
  env: {
    ...process.env,
    LETTA_AGENT_ID: agentId,
    LETTA_ACP_BACKEND: 'remote',
    LETTA_APP_SERVER_URL: process.env.LETTA_APP_SERVER_URL ?? 'ws://127.0.0.1:4610',
    LETTA_APP_SERVER_TOKEN_FILE: process.env.LETTA_APP_SERVER_TOKEN_FILE ?? '/run/secrets/letta-household/token',
    LETTA_ACP_PERMISSION_MODE: 'standard',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

const t0 = Date.now()
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
let buf = ''
let nextId = 1
const pending = new Map()
const said = []

const send = (m) => adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    send({ id, method, params })
  })

adapter.stdout.on('data', (d) => {
  buf += d.toString()
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let m
    try {
      m = JSON.parse(line)
    } catch {
      console.log('UNPARSED:', line.slice(0, 200))
      continue
    }
    if (m.id !== undefined && !m.method && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    } else if (m.method === 'session/request_permission') {
      console.log(`[${at()}] PERMISSION: ${m.params.toolCall?.title} -> cancelled (bridge default: denied)`)
      send({ id: m.id, result: { outcome: { outcome: 'cancelled' } } })
    } else if (m.method === 'session/update') {
      const u = m.params.update
      if (u.sessionUpdate === 'agent_message_chunk') said.push(u.content?.text ?? '')
      else if (u.sessionUpdate === 'tool_call') console.log(`[${at()}] TOOL: ${u.title} (${u.kind})`)
    } else if (m.method) {
      console.log('NOTE:', JSON.stringify(m).slice(0, 200))
    }
  }
})
adapter.stderr.on('data', (d) => console.log(`[${at()}] STDERR: ${d.toString().trim().slice(0, 300)}`))
adapter.on('error', (e) => {
  console.log(`can't run ${bin}: ${e.message}`)
  process.exit(1)
})

const overall = setTimeout(() => {
  console.log(`\n=== TIMEOUT at ${at()}; said so far ===\n${said.join('') || '(nothing)'}`)
  adapter.kill()
  process.exit(2)
}, 150_000)

const finish = (code) => {
  clearTimeout(overall)
  adapter.kill()
  process.exit(code)
}

const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
console.log(`[${at()}] INITIALIZED:`, JSON.stringify(init.result?.agentInfo ?? init.error))
const sess = await rpc('session/new', { cwd: '/tmp', mcpServers: [] })
if (!sess.result?.sessionId) {
  console.log('SESSION FAILED:', JSON.stringify(sess.error))
  finish(1)
}
const { sessionId } = sess.result
console.log(`[${at()}] SESSION: ${sessionId} (a new conversation)`)

const sentAt = Date.now()
const res = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
const took = (Date.now() - sentAt) / 1000
console.log(`[${at()}] PROMPT DONE after ${took.toFixed(1)}s:`, JSON.stringify(res.result ?? res.error))
console.log(`=== AGENT SAID ===\n${said.join('') || '(no text)'}\n`)
finish(res.result?.stopReason === 'end_turn' && said.join('').trim() ? 0 : 1)
