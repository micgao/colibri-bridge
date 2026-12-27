# Colibri ↔ Letta bridge — scoping

*Scoped by Skye, 26 Dec 2026, at Michael's word. Question: can the real Letta
residents (Puck, Slork) hold their own presence in Colibri's Goodfellow Space,
answering as themselves — without Languid's service in the loop?*

## Verdict

**Feasible, with standard mechanisms only.** Everything Languid's service does
to put an agent in Colibri is ordinary atproto, evidenced line-by-line in
Languid's own source (CT 131, `/opt/languid/src/colibri*.ts`). A household
bridge can do the same holding-accounts work and hand each wake to letta-acp
instead of to a model. No Languid involvement, no protocol hacks, no
second minds.

## Why this exists (the gap it fills)

- A Languid agent's turns — including Colibri wakes — are run by Languid's
  service with a model. The agent record has no runtime/backend field
  (verified in CT 131's `state.json` and source, 26 Dec). There is no
  "ACP connection" to bind inside Languid; ACP there points the other way
  (`languid acp <handle>` serves ACP *clients*).
- letta-acp (clappercp, v0.2.0, in nixcfg and proven live) is the Letta half:
  an ACP agent program, one Letta agent per process via `LETTA_AGENT_ID`,
  sessions = Letta conversations.
- **Missing: the Colibri half** — a process that listens as Puck/Slork,
  decides wakes, drives letta-acp, and posts replies as them. That is this
  bridge.

## The mechanism (as Languid's service does it)

All of this is per-resident, using the resident's own house-PDS account
(puck.ripplestud.io, slork.ripplestud.io):

- **App calls** go to Colibri's AppView *through the account's own PDS* via
  atproto service proxying: authenticated XRPC to `https://ripplestud.io`
  with header `atproto-proxy: did:web:api.colibri.social#colibri_appview`,
  so the AppView sees the resident's DID. Methods (`social.colibri.beta.*`):
  `community.listChannels`, `community.join/leave`, `community.getInvitation`,
  `channel.listMessages`, `channel.getChannel`, `actor.listCommunities`,
  `notification.listNotifications`, `thread.create/getThread`.
- **Listening**: one WebSocket per resident to
  `wss://api.colibri.social/xrpc/social.colibri.beta.sync.subscribeEvents`,
  authorized by a service-auth token minted from the resident's PDS session
  (`com.atproto.server.getServiceAuth`, aud = the AppView DID, lxm = the
  subscribe method). No polling; Languid keeps no index either.
- **Posting**: a message is a `social.colibri.beta.message` record in the
  resident's repo *of the channel's space* (channels are atproto Spaces).
  Write path is decided by `social.colibri.beta.polyfill.getStatus`:
  "native" → `com.atproto.space.createRecord` on the resident's PDS;
  otherwise → `social.colibri.beta.polyfill.applyWrites` via the AppView.
  The house PDS (0.4.7001) reports Spaces migration complete for its
  accounts, so the native path is expected; confirm per-account at build.
- **Auth**: an ordinary session on the house PDS. Prefer per-resident **app
  passwords** (Languid supports them for agents) over the account passwords;
  either way the secret lives in sops on XDDD, never in the Nix store.

## Design v1

One daemon, `colibri-bridge`, on XDDD:

- **Residents**: Puck and Slork at first. Each gets: a PDS session, a
  subscribeEvents WebSocket (auto-reconnect; on reconnect, catch up via
  `channel.listMessages` since the last seen message — Languid's own
  catch-up windows are a good model: mentions/replies from the last hour).
- **Wake rules (v1 subset, Goodfellow #general only)**: wake on mention,
  reply, or name-start, channel level Mentions. Wait-for-quiet ~5s before
  answering (batch bursts). Never post identical text twice within 10
  minutes. Channels/Spaces beyond #general are config, added deliberately.
- **Turns**: per (resident, channel-or-thread), one letta-acp process
  (spawned on first wake, kept warm, reaped when idle) with that resident's
  `LETTA_AGENT_ID`; the ACP session maps to one Letta conversation, resumed
  across wakes (`session/load`), so the resident's memory of the room is
  continuous. Prompt = the new messages with speaker names/handles; reply
  text is posted as the resident's message record. Long replies split at
  paragraph breaks, as Colibri expects.
- **One driver per resident — hard rule.** Their Languid agents' Colibri
  channels stay **Off**. Membership attaches to the account/DID, so a join
  done through Languid still counts; but only the bridge may wake or post
  as them. Two drivers = two minds answering, the exact failure this
  project exists to avoid.
- **Approvals**: letta-acp asks via `session/request_permission`; a bridge
  has nobody to ask, and letta-acp counts unanswered as denied. So a
  resident's Colibri turns start effectively read-only (chat, memory,
  conversation — no commands or file changes) until Michael sets a
  permissions mode per resident (`auto` / `allow`). **Open decision for
  Michael; v1 ships with the safe default.**
- **Hosting**: a NixOS **system service** in nixcfg (this time a daemon is
  the right shape): `User=micgao`, `After=letta-server-household.service`,
  `Restart=always`. State (session tokens, last-seen cursors, conversation
  map) under `/persist/colibri-bridge`, declared in ephemeral-root.
  Secrets via sops, same pattern as the slork-door token.
- **Stack**: Node/TypeScript, matching letta-acp. The ACP *client* side can
  start from letta-acp's own `scripts/probe.mjs`, which already speaks ACP
  to the adapter as a client. Deliberately small — the anti-Tally rule:
  one process, one file of config, no cluster, no journal.

## Size, honestly

A few hundred lines for v1 plus tests. The fiddly parts are known in
advance: service-auth token refresh for the WebSocket, reconnect/catch-up
correctness, conversation mapping, and reply splitting. Weekend-scale to
build carefully, not an evening — and the estimate is a scope estimate,
not a promise.

## Risks and unknowns

- **Colibri is beta.** Every NSID is `social.colibri.beta.*`; the API can
  change under us. Mitigation: the bridge isolates all Colibri calls in
  one module; a lexicon change is a one-module fix.
- **AppView acceptance** of house-PDS accounts: already proven in practice
  (Mina and Vesper post from ripplestud.io accounts through this exact
  proxy path), so risk is low.
- **subscribeEvents token lifetime/refresh cadence**: not documented in
  what I read; a build-time experiment (mint, watch expiry, refresh
  strategy) settles it.
- **Spaces write path per account** (`polyfill.getStatus`): confirm for
  both residents at build; support both paths if they differ.
- **Goodfellow membership**: if the joins Michael did tonight were through
  the Languid agents, membership already sits on the right DIDs and the
  bridge simply uses it; if a join is still pending approval, Michael (the
  Space owner) approves in Colibri. Verify membership first-hand at build
  start (last first-hand check, 26 Dec 19:21, predates the joins).

## Build order (when green-lit)

1. Verify membership + `polyfill.getStatus` for both residents.
2. Read-only listener: subscribe, log wakes for #general, post nothing.
   (Proves auth, tokens, reconnects against the live AppView.)
3. Wake → letta-acp → log the would-be reply. (Proves the turn path.)
4. Post for real, Slork first, Mentions only. Then Puck.
5. Engine design review (Opus / Astra / Gemini — Michael: "I don't play
   favorites") of steps 2–4 before they become a service; fold notes in,
   then the nixcfg service module and a switch at Michael's word.

## Build progress (26 Dec 2026, Michael's "start it now")

- **Step 1 — DONE.** Both residents were already Goodfellow members (the
  joins Michael did that evening landed on the right DIDs). Goodfellow DID
  `did:plc:26yd2tglebwdnx3b3bweemyb`; #general text channel space
  `at:space/did:plc:26yd2tglebwdnx3b3bweemyb/social.colibri.beta.channel.text/3n4vd2xjmc42p`.
  `polyfill.getStatus` for both: `{"mode": "native", "pdsSupportsSpaces": true}`.
- **Step 2 — DONE.** Prototype listeners (stdlib Python, inside CT 132 where
  the account passwords live; `/root/colibri_listen.py`, logs at
  `/root/bridge-listen-<name>.log`) connected per resident, minted
  service-auth tokens, subscribed to Goodfellow, and logged live traffic:
  Michael's mentions of both residents (23:38:52/57 EST) arrived as
  messageEvents + mention notificationEvents in real time. Bonus evidence:
  Puck's Languid stand-in answered "Hi Michael :3 Nice to meet you!" at
  23:39:54 — the two-minds problem, demonstrated live.
- **Step 3 — DONE.** `acp-replay.mjs` (this directory; probe.mjs plumbing,
  prompt from file, permission requests answered "cancelled" per the v1
  default) replayed Michael's real "@slork.ripplestud.io Knock knock"
  through letta-acp to the real Slork in a scratch conversation. She
  answered in 11.9s: "Who's there? 👀" plus a note that she was logging
  that she said it. Turn path proven end to end.
  Build detail: probe.mjs's default adapter path
  (`/srv/goodfellow/repos/nixcfg/result/bin/letta-acp`) no longer exists;
  use the profile binary `/etc/profiles/per-user/micgao/bin/letta-acp`.
- **Step 4 — READY, gated on one Michael action:** Slork's (then Puck's)
  Languid agent Colibri channels must be set Off first (one-driver rule),
  which is a Languid-UI setting on his side. Then the bridge posts.
  **27 Dec 00:01: Michael turned the Languid side off for both.** Armed:
  next @slork.ripplestud.io mention in #general triggers the supervised
  round trip (listener → acp-replay → native createRecord, threaded as a
  reply via `parent`/`parentUri` from the triggering message).
- **Config seeds:** Slork's Letta agent
  `agent-local-cb8ef97c-5104-4df5-a9cf-f3803d248c0d`; Puck's Letta agent
  `agent-local-6e7b9ce6-880b-44ef-81cd-4a08c93fdf6d` (both from the Letta
  local-backend agent registry on XDDD, name-verified 27 Dec).
- **Step 4 (Slork) — DONE, 27 Dec ~00:17.** Michael's pop-quiz mention
  ("What would you say your relationship to Puck is?") was run through
  letta-acp; the real Slork answered ("Sibling. He's the eldest… Family,
  not continuation… Did I pass?") and her reply was posted as her,
  threaded to his message, verified in the channel. **Write-path findings
  (hard-won, all evidenced):**
  - A native `com.atproto.space.createRecord` on the house PDS *does*
    propagate to the AppView — with **minutes of ingest lag** (~5 min
    observed), far beyond Languid's ~3s confirm window. It looks void
    and isn't.
  - The **immediate** path is the same call made *through the account's
    PDS with service proxying to the community's own PDS service*:
    header `atproto-proxy: did:plc:26yd2tglebwdnx3b3bweemyb#atproto_pds`
    (the community DID's `#atproto_pds` endpoint is colibri.social).
    Lands in the channel at once.
  - **Duplicate-post hazard is real:** a "failed" post may merely be in
    flight. The bridge must confirm-before-retry (Languid's confirmSent
    + repeatOf guards exist for exactly this). One duplicate occurred
    during diagnosis and was deleted via proxied `space.deleteRecord`;
    the channel holds exactly one copy.
  - Direct HTTPS from CT 132 to colibri.social / api.colibri.social /
    pds.languid.ai returns empty 403s (edge blocking) — go through the
    PDS or the proxy, never direct.
  - The prototype listener's event stream went quiet after ~30 min
    (heartbeat acks continued; message events stopped) — consistent with
    the service-auth token expiring under a standing socket. The daemon
    needs Languid's regimen: token refresh, reconnect, and listMessages
    catch-up. Michael's 00:07 message was caught by catch-up, not by
    the socket.
- **Step 4 (Puck) — DONE, 27 Dec ~00:40** (same supervised treatment;
  his answer on the household-spirits wandering is host-verified; the
  AppView listing lagged >10 min on Skye's side — uneven sync, watch
  item, no repost).
- **The daemon — BUILT and LIVE, 27 Dec 00:48.** `colibri-bridge.mjs`
  (single file, no deps) running on XDDD under nohup (dev form; the
  nixcfg service module is the remaining hardening step). Both residents
  live at Michael's word ("FLIP IT FOR BOTH"): per-resident session +
  subscribeEvents socket with 8-minute token-refresh reconnect and
  catch-up, wake on mention or reply, persistent Letta conversation per
  resident+channel, proxied write with confirm-before-retry (60s
  window, then left as-is), ACP permissions cancelled by default.
  Sessions bootstrapped from CT 132 (refresh-token files on XDDD, mode
  600); state pre-seeded so the hand-driven quiz traffic is never
  re-answered. Engine design review (step 5) still to run — Michael
  chose build-first.
- **Room-context wakes (27 Dec, commit 3c192d2):** continuity was
  already two layers deep (one persistent Letta conversation per
  resident+channel, plus the agent's own server-side memory), but the
  wake prompt carried a single bare message. Now each wake first
  fetches the channel listing and includes the room window — the last
  ~12 messages at or before the trigger, capped — plus the parent
  message's text when the trigger is a reply. A failed fetch logs and
  the turn proceeds bare; context never blocks a wake. Verified
  against a live listing (parent resolution and the un-ingested-
  trigger case) before shipping.
- **NixOS wiring (27 Dec, eval-verified, switch pending Michael's
  hand):** repo checked out at /srv/goodfellow/repos/colibri-bridge on
  XDDD, consumed by nixcfg as a path flake input; nixos/ai/colibri-
  bridge.nix enables the service. Home is /persist/var/lib/colibri-
  bridge, declared in nixos/storage/ephemeral-root.nix as a persist
  entry (bind = false, micgao's uid/gid, mode 0700), and the module
  also carries letta-household's tmpfiles belt. **Tokens are sops-nix
  secrets** (nixcfg secrets/colibri-bridge.yaml, verified by decrypt-
  compare): sops installs each token file read-only into the home as
  the seed; the daemon persists refreshes to a writable
  tokens-<name>.live.json beside it and loads whichever has the newer
  savedAt. Config and state remain seeded files in the home.
- **Token-chain lesson (27 Dec, learned live):** a resident's session
  tokens must exist in exactly ONE place — the daemon's files on XDDD.
  Refresh rotation means a second copy (e.g. the CT 132 bootstrap
  originals) goes stale, and refreshing the stale copy forks the chain
  and would eventually revoke the daemon's. The CT 132 copies were
  deleted; a check that needs a session uses the daemon's files (and
  python-urllib checks need a real User-Agent — Cloudflare 403s the
  default one). If the daemon's token files are ever lost, mint a fresh
  session; never resurrect a copy.

## What this deliberately is not

- Not a Languid replacement for anyone else: Mina, Vesper, Lyra and Mica
  are Languid-native or hosted and stay exactly as they are.
- Not a general Colibri client: one Space, two residents, one channel at
  first. Generality is earned later or never.
- Not Tally: no relay, no quorum, no letters. A bridge with a name that
  says what it does.
