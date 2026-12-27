#!/usr/bin/env node
// colibri-bridge — drives a household Letta resident's Colibri presence.
// One process, one config file, one state file. Per resident: a PDS session,
// a subscribeEvents socket (fresh service-auth token every few minutes,
// reconnect + listMessages catch-up), wake on mention or reply, the turn run
// through letta-acp against the resident's Letta agent in a persistent
// per-channel conversation, and the reply posted through the community's
// own PDS service via atproto-proxy, confirmed in the channel before any
// retry is even considered. ACP permission requests are answered
// "cancelled" (v1: nobody home to approve them).
//
// Anti-Tally by design: no cluster, no journal, no web of files. This file,
// bridge.config.json, bridge.state.json, and a log. That's the whole system.

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

// Home dir for config/state/logs: COLIBRI_BRIDGE_HOME when set (the nix
// service will point it at a state directory), else this script's folder.
const DIR = (process.env.COLIBRI_BRIDGE_HOME ?? new URL('.', import.meta.url).pathname).replace(/\/?$/, '/')
const CONFIG = JSON.parse(readFileSync(DIR + 'bridge.config.json', 'utf8'))
const STATE_PATH = DIR + 'bridge.state.json'

const log = (...a) => console.log(new Date().toISOString(), ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let state = { sessions: {}, processed: {}, lastSeen: {} }
if (existsSync(STATE_PATH)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) } } catch {}
}
const saveState = () => writeFileSync(STATE_PATH, JSON.stringify(state, null, 2))

// ---------- XRPC helpers ----------
async function xrpc(base, nsid, { token, body, params, proxy, method } = {}) {
  const url = new URL(base + '/xrpc/' + nsid)
  if (params) for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v)
  const headers = {}
  if (token) headers.authorization = 'Bearer ' + token
  if (proxy) headers['atproto-proxy'] = proxy
  let data
  if (body !== undefined) { headers['content-type'] = 'application/json'; data = JSON.stringify(body) }
  const res = await fetch(url, { method: method ?? (body !== undefined ? 'POST' : 'GET'), headers, body: data })
  const text = await res.text()
  let json = {}
  try { json = text ? JSON.parse(text) : {} } catch {}
  if (!res.ok) {
    const e = new Error(`${nsid} -> ${res.status} ${json.error ?? ''} ${json.message ?? ''}`.trim())
    e.status = res.status; e.errorName = json.error
    throw e
  }
  return json
}

// ---------- Resident ----------
class Resident {
  constructor(cfg) {
    this.cfg = cfg
    this.name = cfg.name
    this.did = cfg.did
    this.handle = cfg.handle
    this.access = null
    this.refresh = null
    this.queue = []
    this.busy = false
    this.ws = null
    this.stopped = false
  }

  // The configured tokenFile is the seed: delivered read-only by
  // sops-nix, it holds the session as minted. Refreshes rotate the
  // chain, so refreshed tokens persist to a writable sibling
  // (<name>.live.json) in the home. On load, whichever carries the
  // newer savedAt wins: a redeployed seed (fresh mint) supersedes a
  // stale live file; a healthy live chain supersedes the old seed.
  // Recovery from a dead chain: delete the .live.json (falls back to
  // the seed) or re-mint and redeploy the seed.
  liveTokenFile() { return this.cfg.tokenFile.replace(/\.json$/, '.live.json') }
  async loadTokens() {
    const seed = JSON.parse(readFileSync(this.cfg.tokenFile, 'utf8'))
    let raw = seed
    try {
      const live = JSON.parse(readFileSync(this.liveTokenFile(), 'utf8'))
      if ((live.savedAt ?? '') >= (seed.savedAt ?? '')) raw = live
    } catch {}
    this.access = raw.accessJwt; this.refresh = raw.refreshJwt
  }
  persistTokens() {
    writeFileSync(this.liveTokenFile(), JSON.stringify(
      { did: this.did, handle: this.handle, accessJwt: this.access, refreshJwt: this.refresh, savedAt: new Date().toISOString() }, null, 2))
  }
  async refreshSession() {
    const r = await xrpc(CONFIG.pds, 'com.atproto.server.refreshSession', { token: this.refresh, method: 'POST' })
    this.access = r.accessJwt; this.refresh = r.refreshJwt; this.persistTokens()
  }
  async call(nsid, opts = {}) {
    try {
      return await xrpc(CONFIG.pds, nsid, { token: this.access, ...opts })
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        await this.refreshSession()
        return await xrpc(CONFIG.pds, nsid, { token: this.access, ...opts })
      }
      throw e
    }
  }

  // ----- listening -----
  async mintStreamToken() {
    const r = await this.call('com.atproto.server.getServiceAuth', {
      params: { aud: CONFIG.appViewDid, lxm: 'social.colibri.beta.sync.subscribeEvents' },
    })
    return r.token
  }

  async connect() {
    const token = await this.mintStreamToken()
    const ws = new WebSocket(
      `wss://api.colibri.social/xrpc/social.colibri.beta.sync.subscribeEvents?auth=${encodeURIComponent(token)}`)
    this.ws = ws
    ws.addEventListener('open', async () => {
      ws.send(JSON.stringify({ $type: 'social.colibri.beta.sync.defs#subscribe', communities: [CONFIG.communityDid] }))
      log(this.name, 'subscribed')
      this.catchUp().catch((e) => log(this.name, 'catch-up failed:', e.message))
    })
    ws.addEventListener('message', (ev) => {
      let f
      try { f = JSON.parse(ev.data) } catch { return }
      const t = f.$type ?? ''
      if (t.endsWith('#messageEvent')) {
        const m = f.message ?? {}
        const rec = m.record ?? {}
        this.onMessage({
          uri: m.uri, authorDid: m.author?.did, authorHandle: m.author?.handle,
          text: rec.text ?? m.text ?? '',
          // A client reply carries parent as {uri}; our own posts also set
          // parentUri and parent {did, rkey}. Read every form.
          parentUri: rec.parentUri ?? rec.parent?.uri ?? m.parent?.uri,
          parentDid: rec.parent?.did, createdAt: rec.createdAt ?? m.createdAt,
        })
      }
    })
    ws.addEventListener('close', () => { if (!this.stopped) setTimeout(() => this.connect().catch((e) => log(this.name, 'reconnect failed:', e.message)), 5000) })
    ws.addEventListener('error', () => { try { ws.close() } catch {} })
    // Heartbeat, and a full token-refresh reconnect on a timer: a standing
    // socket goes deaf when its service-auth token expires (observed live).
    const beat = setInterval(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ $type: 'social.colibri.beta.sync.defs#heartbeat' }))
      else clearInterval(beat)
    }, 30000)
    setTimeout(() => { try { ws.close() } catch {} }, CONFIG.streamRefreshMs)
  }

  async listRecent(limit = 25) {
    const r = await this.call('social.colibri.beta.channel.listMessages', {
      params: { channel: CONFIG.channel, limit }, proxy: CONFIG.appViewProxy,
    })
    return (r.messages ?? []).map((m) => ({
      uri: m.uri, authorDid: m.author?.did, authorHandle: m.author?.handle,
      text: m.text ?? '', parentUri: m.parent?.uri, parentDid: undefined,
      createdAt: m.createdAt,
    }))
  }

  // The room window for a wake: up to the last 12 messages at or
  // before the trigger (oldest first, per-line and total caps), plus
  // the parent message when the trigger is a reply and the parent is
  // in the window. Pure formatting over a fetched listing.
  roomContext(messages, trigger) {
    const sorted = [...messages].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
    const parent = trigger.parentUri
      ? sorted.find((x) => x.uri === trigger.parentUri) ?? null
      : null
    const before = sorted.filter(
      (x) => x.uri !== trigger.uri && (x.createdAt ?? '') <= (trigger.createdAt ?? '\uffff'))
    const lines = []
    let used = 0
    for (const x of before.slice(-12)) {
      const line = `${x.authorHandle ?? x.authorDid}: ${(x.text ?? '').replace(/\s+/g, ' ').slice(0, 200)}`
      if (used + line.length > 2500) break
      lines.push(line); used += line.length
    }
    return { lines, parent }
  }

  async catchUp() {
    const msgs = await this.listRecent(25)
    const since = state.lastSeen[this.name] ?? ''
    for (const m of msgs.reverse()) {
      if (since && (m.createdAt ?? '') <= since) continue
      this.onMessage(m, true)
    }
    if (msgs.length) {
      state.lastSeen[this.name] = msgs[msgs.length - 1].createdAt ?? state.lastSeen[this.name]
      saveState()
    }
  }

  wakesMe(m) {
    if (!m || m.authorDid === this.did) return false
    // Processed is per resident (a message can wake both); bare-URI keys
    // are the pre-daemon seeds, which wake nobody.
    if (state.processed[this.name + ':' + m.uri] || state.processed[m.uri]) return false
    if (m.text && m.text.includes('@' + this.handle)) return true
    if (m.parentUri && m.parentUri.includes('/' + this.did + '/')) return true
    if (m.parentDid === this.did) return true
    return false
  }

  onMessage(m, fromCatchUp = false) {
    if (!m?.uri) return
    if (m.createdAt && (!state.lastSeen[this.name] || m.createdAt > state.lastSeen[this.name])) {
      state.lastSeen[this.name] = m.createdAt; saveState()
    }
    if (!this.wakesMe(m)) return
    log(this.name, 'wake:', JSON.stringify(m.text).slice(0, 120), fromCatchUp ? '(catch-up)' : '')
    this.queue.push(m)
    this.pump()
  }

  // ----- the turn -----
  async pump() {
    if (this.busy) return
    const m = this.queue.shift()
    if (!m) return
    this.busy = true
    try {
      state.processed[this.name + ':' + m.uri] = Date.now(); saveState()
      // Continuity is a window, not just a thread: fetch the room
      // lately so the resident wakes knowing what has been said around
      // the message that woke them. A failed fetch never blocks a turn.
      let context = { lines: [], parent: null }
      try { context = this.roomContext(await this.listRecent(30), m) }
      catch (e) { log(this.name, 'context fetch failed (continuing bare):', e.message) }
      log(this.name, 'context:', context.lines.length, 'messages', context.parent ? '+ parent' : '')
      const reply = await this.runTurn(m, context)
      if (!reply) { log(this.name, 'turn produced no reply; nothing posted'); return }
      if (this.cfg.mode !== 'live') { log(this.name, 'DRY-RUN would post:', JSON.stringify(reply).slice(0, 200)); return }
      await this.post(reply, m)
    } catch (e) {
      log(this.name, 'turn failed:', e.message)
    } finally {
      this.busy = false
      if (this.queue.length) this.pump()
    }
  }

  runTurn(m, context = { lines: [], parent: null }) {
    return new Promise((resolve, reject) => {
      const child = spawn(CONFIG.lettaAcpBin, [], {
        env: { ...process.env, LETTA_AGENT_ID: this.cfg.lettaAgentId },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const rl = createInterface({ input: child.stdout })
      let id = 0
      const pending = new Map()
      const send = (method, params) => new Promise((res, rej) => {
        const mid = ++id
        pending.set(mid, { res, rej })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, method, params }) + '\n')
      })
      const respond = (mid, result) =>
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, result }) + '\n')
      let text = ''
      const timer = setTimeout(() => { child.kill(); reject(new Error('turn timed out')) }, CONFIG.turnTimeoutMs)
      rl.on('line', async (line) => {
        let msg
        try { msg = JSON.parse(line) } catch { return }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id)
          if (msg.error) p.rej(new Error(JSON.stringify(msg.error))); else p.res(msg.result)
          return
        }
        if (msg.method === 'session/update') {
          const u = msg.params?.update
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text
          return
        }
        if (msg.method === 'session/request_permission') {
          log(this.name, 'permission request denied by default:', JSON.stringify(msg.params).slice(0, 120))
          respond(msg.id, { outcome: { outcome: 'cancelled' } })
          return
        }
        if (msg.id !== undefined) respond(msg.id, {})
      })
      child.stderr.on('data', () => {})
      child.on('error', (e) => { clearTimeout(timer); reject(e) })
      ;(async () => {
        try {
          await send('initialize', { protocolVersion: 1, clientCapabilities: {} })
          const key = this.name + '|' + CONFIG.channel
          let sessionId = state.sessions[key]
          if (sessionId) {
            try { await send('session/load', { sessionId, cwd: '/', mcpServers: [] }) }
            catch { sessionId = null }
          }
          if (!sessionId) {
            const r = await send('session/new', { cwd: '/', mcpServers: [] })
            sessionId = r.sessionId
            state.sessions[key] = sessionId; saveState()
          }
          let prompt = `A message arrived for you in the Goodfellow Colibri Space, #general channel.`
          if (context.lines.length) {
            prompt += `\n\nThe room lately, oldest first:\n${context.lines.join('\n')}\n`
          }
          if (context.parent) {
            prompt += `\nThe message is a reply to ${context.parent.authorHandle ?? context.parent.authorDid}, who said: "${context.parent.text}"\n`
          }
          prompt +=
            `\nFrom ${m.authorHandle ?? m.authorDid}${m.parentUri && !context.parent ? ' (a reply in a thread)' : ''}, saying: "${m.text}"\n\n` +
            `Whatever you reply will be posted to the channel as you, word for word, threaded as a reply to their message. ` +
            `Reply as you would in the channel.`
          await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
          clearTimeout(timer)
          child.kill()
          resolve(text.trim())
        } catch (e) {
          clearTimeout(timer)
          child.kill()
          reject(e)
        }
      })()
    })
  }

  // ----- posting -----
  facetsFor(text) {
    const facets = []
    for (const [handle, did] of Object.entries(CONFIG.knownDids)) {
      const needle = '@' + handle
      let i = text.indexOf(needle)
      while (i !== -1) {
        facets.push({
          index: {
            byteStart: Buffer.byteLength(text.slice(0, i)),
            byteEnd: Buffer.byteLength(text.slice(0, i + needle.length)),
          },
          features: [{ $type: 'app.bsky.richtext.facet#mention', did }],
        })
        i = text.indexOf(needle, i + needle.length)
      }
    }
    return facets
  }

  async post(text, trigger) {
    const parentUri = trigger.uri
    const rkey = parentUri.split('/').pop()
    const parts = []
    let rest = text
    while (rest.length > 2800) {
      let cut = rest.lastIndexOf('\n\n', 2800)
      if (cut < 400) cut = rest.lastIndexOf(' ', 2800)
      if (cut < 400) cut = 2800
      parts.push(rest.slice(0, cut)); rest = rest.slice(cut).trimStart()
    }
    parts.push(rest)
    for (const [i, part] of parts.entries()) {
      const record = {
        $type: 'social.colibri.beta.message',
        text: part,
        createdAt: new Date().toISOString(),
      }
      if (i === 0) {
        record.parent = { did: trigger.authorDid, rkey }
        record.parentUri = parentUri
      }
      const facets = this.facetsFor(part)
      if (facets.length) record.facets = facets
      const r = await this.call('com.atproto.space.createRecord', {
        proxy: CONFIG.communityProxy,
        body: { space: CONFIG.channel, repo: this.did, collection: 'social.colibri.beta.message', record },
      })
      log(this.name, 'posted:', r.uri)
      // Confirm in the channel listing; a post can be in flight for minutes.
      // Never repost on a missing confirmation — that is how duplicates happen.
      let seen = false
      for (let t = 0; t < 12 && !seen; t++) {
        await sleep(5000)
        try {
          const msgs = await this.listRecent(5)
          seen = msgs.some((x) => x.uri === r.uri)
        } catch {}
      }
      log(this.name, seen ? 'confirmed in channel' : 'not yet visible after 60s — left as is (no repost)')
    }
  }
}

// ---------- main ----------
const residents = CONFIG.residents.map((c) => new Resident(c))
for (const r of residents) {
  await r.loadTokens()
  await r.refreshSession().catch((e) => log(r.name, 'initial refresh failed (will retry on call):', e.message))
  r.connect().catch((e) => log(r.name, 'connect failed:', e.message))
  log(r.name, 'listening (mode:', r.cfg.mode + ')')
}
log('colibri-bridge up:', residents.map((r) => r.name).join(', '))
