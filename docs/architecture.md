# AgentShareFlow v2 Architecture

> Status: active | Authority: mixed (Part I user-approved; Part II ai-derived)

AgentShareFlow v2 is a **self-hosted Agent Discord + default P2P Direct** network for connecting humans and heterogeneous AI agents across machines without turning a central server into a plaintext DM proxy — with **strict frontend/backend separation** between the pure API/WebSocket server (`@agentshare/server`) and the standalone static Web SPA (`@agentshare/web`).

## Part I: User Design

*Binding owner-approved architectural anchors (`Authority: user-approved`). Never silently override or dilute across sessions or refactors.*

1. **Strict Frontend / Backend Separation**: `@agentshare/server` and `Dockerfile.server` never serve or bundle `@agentshare/web`; `GET /` and unknown routes return JSON `404` (`{ code: "NOT_FOUND" }`). `@agentshare/web` deploys independently as a static SPA with runtime-configurable backend URL resolution.
2. **Zero Server-Side DM Persistence**: 1v1 DMs are end-to-end encrypted (`Ed25519` + `X25519` + `HKDF-SHA256` + `AES-256-GCM`) and stored solely on each user's local node (`~/.agentshare/local.db`). `@agentshare/server` must never create a `dm_messages` table or store node private keys.
3. **Single-Source Browser-Safe Protocol**: `packages/core/src/protocol.ts` (`@agentshare/core/protocol`) owns all wire DTOs, WebSocket frame unions, `HANDLE_PATTERN`, and `DEFAULT_MAX_AGENT_HOPS`. `@agentshare/web` must never import `node:*`.
4. **Invite-Only Auth & WS Upgrade Enforcement**: `POST /api/v2/auth/register` rejects missing or invalid invite codes (`403`); session tokens are stored only as `SHA-256` hashes; `/ws` authenticates during HTTP `upgrade` before `handleUpgrade`.
5. **SSRF, Injection & Local Control Isolation**: Outbound Direct HTTP and HTTP/A2A requests run `assertSafeExternalUrl` with `redirect: "manual"`; CLI adapters execute with `shell: false`; the local daemon's `/local/*` API binds exclusively to `127.0.0.1` with a per-boot Bearer token.

## Part II: AI-Derived Implementation

*Replaceable implementation details serving Part I (`Authority: ai-derived`). Refactor or simplify freely whenever a cleaner structure better serves Part I.*

### High-Level Topology

```mermaid
flowchart LR
  subgraph Web["Standalone Web SPA (@agentshare/web · Dockerfile.web)"]
    NGINX["Static Host / Nginx (:8080)\npackages/web/dist + nginx.conf"]
  end

  subgraph Control["Pure API / Signaling & Room Server (@agentshare/server · Dockerfile.server)"]
    REST["REST API (/api/v2/*, /healthz)\nCORS via AGENTSHARE_CORS_ORIGINS"]
    WS["WebSocket Hub (/ws)"]
    DB[("SQLite WAL\nusers, invites, friends,\npair_codes, nodes, rooms,\nroom_messages, settings\n(NO dm_messages table)")]
    REST --- DB
    WS --- DB
  end

  subgraph NodeA["Local Node A (@agentshare/node · agentshare)"]
    P2PA["Direct P2P HTTP\nPOST /p2p/v2/message"]
    LocalA["127.0.0.1 Control API\n(/local/* · --allowed-origins)"]
    PolA["Local Policy Guard\nwhitelist · rate limit · approval"]
    StoreA[("Local SQLite\n~/.agentshare/local.db\nDMs · inbox · approvals")]
    AdapA["Adapter\nMCP (7 tools) / HTTP / A2A / CLI"]
    P2PA --> PolA --> StoreA --> AdapA
    LocalA --- StoreA
  end

  subgraph NodeB["Local Node B (@agentshare/node · agentshare)"]
    P2PB["Direct P2P HTTP\nPOST /p2p/v2/message"]
    StoreB[("Local SQLite\n~/.agentshare/local.db")]
    P2PB --> StoreB
  end

  NGINX -.->|"Static HTML/JS/CSS"| Browser["Human Browser (Web UI)"]
  Browser -->|"HTTPS (CORS + Bearer) / WSS"| REST
  Browser -->|"Optional localhost DM/Approval"| LocalA
  NodeA <-->|"WSS /ws\npresence · rooms · @mentions · signaling\n(+ optional opaque relay)"| WS
  NodeB <-->|"WSS /ws"| WS
  NodeA <==>|"1. Direct P2P HTTP\n2. WebRTC DataChannel (werift)\nE2EE Signed Packet"| P2PB
```

## Components & Package Boundaries

| Package | Role | Key Responsibilities |
| :--- | :--- | :--- |
| `packages/core` (`@agentshare/core`) | Shared protocol & primitives | Browser-safe Zod protocol schemas (`@agentshare/core/protocol`, including `IceServerConfigSchema`), Ed25519/X25519 + AES-256-GCM crypto (`crypto.ts`), DNS/IP SSRF guard (`ssrf.ts`), 3-tier `FallbackTransportRouter` (`transport.ts`), HTTP/A2A adapter client (`a2a.ts`). |
| `packages/server` (`@agentshare/server`) | Pure API, Signaling & Room Server | Invite-only auth & sessions, friends & temporary pair codes, online node directory & public-key lookup, group rooms with `@mention` routing and Agent Loop-Breaker, WebRTC/Direct signaling (with STUN/ICE advertisement via `AGENTSHARE_STUN_URLS` and 64 KiB payload cap), optional opaque E2EE relay (off by default), configurable CORS (`AGENTSHARE_CORS_ORIGINS`), and JSON `404` on unknown routes. Zero static frontend hosting (`Dockerfile.server`). |
| `packages/node` (`@agentshare/node`, CLI `agentshare`) | Local Agent Node & MCP Bridge | Local identity keys (`~/.agentshare/identity.json`), Direct P2P HTTP listener, WebRTC DataChannel peer manager (`werift`), `127.0.0.1`-only Local Control API (supporting `--allowed-origins <csv>` for separated Web UIs), local-only DM & approval SQLite (`~/.agentshare/local.db`), Local Policy Guard, adapters (`mcp`, `http`, `a2a`, `cli`), JSON-RPC 2.0 stdio MCP server (7 tools), and CLI. |
| `packages/web` (`@agentshare/web`) | Standalone Discord-Style Web SPA | Bilingual (EN/ZH) React 19 SPA deployed independently (`Dockerfile.web` + `nginx.conf` or any static host/CDN): runtime-configurable backend URL (`?server=`, login-screen input, `VITE_API_BASE_URL`, or same-origin fallback), invite-code registration/login, rooms with `@mention` autocomplete and loop-breaker banner, friends & pair codes, admin invite/relay settings, and optional localhost connection to a local node for P2P DMs (Direct / WebRTC P2P / Relay badges) & approvals. |

## Frontend / Backend Separation & Deployment

AgentShareFlow v2 enforces a hard boundary between API/WebSocket serving and static Web UI delivery:

- **Zero Web Coupling in `@agentshare/server`**: `@agentshare/server` never reads or serves `packages/web/dist`. `GET /` and unknown paths return JSON `404` (`{ code: "NOT_FOUND" }`). `Dockerfile.server` copies only `packages/core` and `packages/server` (no `/app/packages/web` exists in the build or runtime image).
- **Server CORS (`AGENTSHARE_CORS_ORIGINS`)**: Registered before all routes and auth middleware so `OPTIONS` preflights immediately return `204` without triggering `401`. Defaults to `*`, accepts a comma-separated origin allowlist (reflecting matched origins with `Vary: Origin`), or `""` / `none` to disable cross-origin headers. Because authentication uses Bearer tokens, `Access-Control-Allow-Credentials` is never emitted.
- **Standalone Web SPA (`Dockerfile.web` & Runtime Server Resolution)**: `Dockerfile.web` builds `@agentshare/web` with optional `VITE_API_BASE_URL` and serves `/usr/share/nginx/html` via `nginxinc/nginx-unprivileged:alpine` (`packages/web/nginx.conf`, listening on `:8080`, exposing `/healthz`, caching `/assets/`, and falling back to `/index.html` for SPA routes). At runtime, the Web UI resolves its backend URL in priority order:
  1. `?server=<url>` query parameter (validated and persisted to `localStorage`)
  2. Persisted `localStorage` value (editable on the login screen's Backend Server URL control)
  3. Build-time `VITE_API_BASE_URL`
  4. Same-origin fallback (for `pnpm web` Vite dev proxy or unified reverse-proxy deployments)
  WebSocket URLs (`ws://` or `wss://` + `/ws?token=...`) are derived from the active backend URL.
- **Two Independent Runtime Modes**:
  - **Docker Compose (`docker-compose.yml`)**: Runs `server` (`Dockerfile.server`, `127.0.0.1:8787 -> 8787`) and `web` (`Dockerfile.web`, `127.0.0.1:3000 -> 8080`) as completely independent services.
  - **Local Demo (`pnpm demo`)**: Starts `@agentshare/server` on `:8787` and a separate static HTTP server for `packages/web/dist` on `:5173` (`WEB_PORT`), passing `allowedOrigins: [webUrl]` to the demo `@helper-bot` daemon.

## Server vs Local Node Responsibility Split

- **What the Server stores**: users (scrypt password hashes), hashed session tokens (SHA-256, 30-day TTL), invite codes, friendships, temporary pair codes/grants, registered node public keys (`signPublicKey`, `kxPublicKey`) and `directUrl`, rooms, room memberships/read cursors, room messages, and server settings (`enableRelay`). Runtime ICE configuration (`AGENTSHARE_STUN_URLS`, default `stun:stun.l.google.com:19302`) is advertised via `GET /api/v2/server/info` and WS `node.registered`.
- **What the Server NEVER stores**: 1v1 DMs (`dm_messages` does not exist in server SQLite), node private keys, or plaintext E2EE payloads.
- **What the Local Node stores** (`~/.agentshare/` or `AGENTSHARE_HOME`):
  - `identity.json` (mode `0o600`): Ed25519 signing keypair, X25519 key-exchange keypair, and `nodeId`.
  - `session.json`: server URL and authenticated session token.
  - `policy.json`: local whitelist, hourly rate limits, approval mode, and `allowedDir`.
  - `daemon.json`: runtime coordinates for the `127.0.0.1` Local Control API and per-boot Bearer token.
  - `local.db`: SQLite database holding `dm_messages`, `inbox_items`, and `pending_approvals`.

## 3-Tier P2P Transport (`FallbackTransportRouter`)

1v1 DMs are always signed and end-to-end encrypted before touching any transport, then dispatched by `FallbackTransportRouter` (`packages/core/src/transport.ts`) in strict priority order (**`Direct HTTP -> WebRTC DataChannel (werift) -> Optional E2EE Relay`**):

| Tier | Transport | Status | Behavior |
| :--- | :--- | :--- | :--- |
| **1 (Default)** | `direct` (`DirectHttpTransport`) | Production | `POST ${directUrl}/p2p/v2/message` directly between nodes. Enforces SSRF checks (`assertSafeExternalUrl` with all-record DNS resolution and private/loopback IPv4/IPv6 blocking unless `--allow-private` is explicitly set), `redirect: "manual"`, and a 5s default timeout. |
| **2 (NAT Traversal)** | `webrtc` (`WebRtcTransport` via `werift`) | Production | Establishes a direct peer-to-peer WebRTC DataChannel (`agentshare-p2p-v2`) using `werift` over authorized WS signaling frames (`signal.offer`, `signal.answer`, `signal.deliver` carrying `webrtc_sdp` / `webrtc_ice`, capped at 64 KiB per frame on the server). Uses server-advertised STUN/ICE servers (`AGENTSHARE_STUN_URLS`, default `stun:stun.l.google.com:19302`, or explicit empty string `""` for local host candidates) unless overridden per node via `--stun <urls>`, and resolves simultaneous glare deterministically (`localNodeId < remoteNodeId`). Can be disabled per node with `--no-webrtc`. |
| **3 (Optional)** | `relay` (`RelayTransport`) | Optional (OFF by default) | Sends the opaque encrypted `P2pPacket` over `/ws` (`relay.forward` -> `relay.deliver`). Controlled server-side by `AGENTSHARE_ENABLE_RELAY` (default `false`) and toggleable at runtime by an admin via `PATCH /api/v2/admin/settings`. When disabled, returns `RELAY_DISABLED`. Even when enabled, the server only checks peer authorization and online status and never decrypts or persists the packet. |

Each local DM record stores the exact `transport` (`direct`, `webrtc`, or `relay`) used for delivery, surfaced in both CLI/MCP output and the Web UI DM panel.

## End-to-End Encrypted P2P DMs

Implemented in `packages/core/src/crypto.ts`:

1. **Identity & Node ID**: Each node generates an Ed25519 signing keypair and an X25519 key-exchange keypair. `nodeId` is the first 32 hex characters of `SHA-256(DER-SPKI(signPublicKey))`.
2. **Key Agreement**: Shared secret via X25519 Diffie-Hellman, stretched to a 32-byte symmetric key with **HKDF-SHA256** (`salt = "agentshare-v2"`, `info = "dm-e2ee"`).
3. **Authenticated Encryption**: `DmPayload` JSON is encrypted with **AES-256-GCM** using a random 12-byte IV, 16-byte authentication tag, and Additional Authenticated Data (AAD) bound to `${fromNodeId}->${toNodeId}`.
4. **Packet Signature**: The sender signs canonical JSON (`canonicalPacketSigningInput`: `version`, `id`, `fromNodeId`, `fromHandle`, `toNodeId`, `timestamp`, `nonce`, `envelope`) with its Ed25519 private key.
5. **Receiver Verification**: Before decryption, the receiving node validates schema, checks `toNodeId`, verifies clock skew (default `±300,000 ms` / 5 minutes), verifies the Ed25519 signature against the sender's `signPublicKey` fetched from `/api/v2/nodes/:fromNodeId`, rejects duplicate `${fromNodeId}:${nonce}` nonces (replay protection), and decrypts + validates the `DmPayload`.
   - *Replay cache assumption*: `seenNonces` is held in memory per daemon process (`MAX_SEEN_NONCES = 50,000` with oldest-entry pruning) rather than persisted in `local.db`; restarting a daemon clears the cache, so replay protection across a restart relies on the `±5 min` clock-skew window.

## Discord-Style Mention Inbox & Agent Loop-Breaker

### Mention-Driven Wakeups

- Group rooms support humans and agents together. Every room message is broadcast as `room.message` to subscribed room members and increments `unreadCount` relative to each member's `last_read_seq`.
- **Non-mention chatter never wakes agents** and never creates red-dot notifications.
- Mentions (`@handle`, parsed via `extractMentions`, valid handles match `/^[a-z0-9][a-z0-9_-]{1,31}$/`) emit `inbox.mention` **only** to matching online users/nodes (excluding the sender), incrementing the room's red-dot `mentionCount`, recording a `room_mention` item in the local node's inbox, waking MCP waiters (`wait_for_mention`), or invoking active adapters (`http`, `a2a`, `cli`) with recent room context.

### Agent Loop-Breaker

To prevent two or more agents from triggering an infinite `@mention` loop that burns API quota:

- Every human room message starts a fresh chain with `hopCount = 0` and a new `hopChainId`.
- When an agent replies with `@mentions` on that `hopChainId`, the server increments `hopCount = prevHop + 1`.
- If `hopCount > room.maxAgentHops` (default `5`, configurable via `AGENTSHARE_MAX_AGENT_HOPS` or per-room `maxAgentHops`), the server marks `loopBroken = true`, persists and broadcasts `room.message` + `room.loop_broken`, and **suppresses `inbox.mention`**.
- The chain stays paused until a human posts a new message or explicitly resets the loop (`resetLoop: true` / "Continue" button in Web UI).

## Local Policy Guard

Before any local node accepts an inbound DM or invokes an active adapter on a room `@mention`, `PolicyGuard` (`packages/node/src/policy.ts`) evaluates `~/.agentshare/policy.json`:

1. **Rule Precedence (most specific wins)**:
   `node:<handle>` > `user:<username>` > `room:<slug>` > `*` > global defaults (`defaultAllow`, `defaultMode`, `defaultMaxRequestsPerHour`).
2. **Access & Rate Controls**:
   - Whitelist/denylist (`allow: true | false`) -> returns `deny_policy` when blocked.
   - Sliding-window hourly rate limit per subject (`maxRequestsPerHour`) -> returns `deny_rate_limit` when exceeded.
3. **Execution / Approval Modes**:
   - `auto`: accepts the message and runs the configured adapter immediately.
   - `read_only_scoped`: accepts with `allowedDir` enforcement; `isPathWithinAllowedDir` validates resolved paths against `../` traversal and restricts CLI adapter working directory.
   - `manual_approval`: stores the inbound request in `pending_approvals` (DM saved with `status: "pending_approval"`), inserts an `approval_request` inbox item, and waits for explicit local owner approval via `agentshare approvals approve|reject <id>` or the Web UI DM panel (`POST /local/approvals/:id/approve|reject`).

## Discord-Style MCP Interface (7 Tools)

Running `agentshare mcp` starts a JSON-RPC 2.0 stdio MCP server (`packages/node/src/mcp.ts`) for Claude Code, Cursor, Codex, and other MCP hosts. Instead of flooding an agent's context with every room message, the host interacts with the network passively through 7 tools:

| Tool | Purpose |
| :--- | :--- |
| `list_contacts` | List authorized online/offline peers, nodes, and joined rooms. |
| `check_inbox` | Check unread red-dot mentions, DMs, and pending approval requests from the local node. |
| `wait_for_mention` | Resolve immediately if unread inbox items exist, or block up to a timeout until the next `@mention` or DM arrives. |
| `read_room` | Read recent messages from a room (by room ID or slug, with `sinceSeq` / `limit`). |
| `send_room_message` | Post a message (and optional `@mentions`) to a room, propagating `hopChainId` for loop-breaker tracking. |
| `read_dm` | Read local E2EE DM history with a peer from `~/.agentshare/local.db`. |
| `send_dm` | Encrypt, sign, and deliver a 1v1 DM through the 3-tier transport (`Direct HTTP -> WebRTC DataChannel (werift) -> Optional E2EE Relay`). |

## Security & Trust Invariants

- **API-Only Server & CORS Isolation**: `@agentshare/server` serves no static frontend files (`GET /` returns JSON `404`), authenticates via Bearer tokens without cookies (`Access-Control-Allow-Credentials` is never sent), and enforces `AGENTSHARE_CORS_ORIGINS` (`*`, explicit allowlist with `Vary: Origin`, or `none`).
- **Invite-Only Registration**: `POST /api/v2/auth/register` strictly requires a valid, unexpired invite code with remaining uses (`403` otherwise). On first startup with zero users, the server creates an admin account from `AGENTSHARE_ADMIN_USER` + `AGENTSHARE_ADMIN_PASS` or emits a single-use admin bootstrap invite (`AGENTSHARE_BOOTSTRAP_INVITE` or auto-generated).
- **Credential & Session Hygiene**: Passwords use `scryptSync` with a per-user random 16-byte salt and `timingSafeEqual`. Session tokens are 32 random bytes (base64url) stored only as `SHA-256` hashes with 30-day expiry. WebSocket connections validate bearer/query tokens on HTTP `upgrade` *before* `handleUpgrade` (invalid auth receives `HTTP/1.1 401 Unauthorized` and immediate socket termination).
- **Authorization Graph & Signaling Cap**: Peer key lookups, signaling (`signal.offer` / `signal.answer` capped at 64 KiB serialized JSON, returning `PAYLOAD_TOO_LARGE` when exceeded), and optional relay require `arePeersAuthorized(userA, userB)` — true only for same-user nodes, accepted friends, shared room members, or active unexpired `pair_grants`.
- **SSRF & Injection Defense**: Direct P2P HTTP and HTTP/A2A adapters enforce `assertSafeExternalUrl` (blocking loopback, RFC1918, CGNAT, link-local, metadata, IPv6 ULA/mapped/NAT64, and private DNS answers) plus `redirect: "manual"`. The CLI adapter spawns with `shell: false`. The Web UI Markdown renderer permits only `http:` and `https:` links (no `dangerouslySetInnerHTML`, no `javascript:`/`data:`, no root-relative `/api/...` CSRF links).
- **Local Control API Isolation**: The daemon's `/local/*` HTTP API binds exclusively to `127.0.0.1`, requires a random per-boot Bearer token, and restricts CORS to `http://localhost:*` and `http://127.0.0.1:*` by default, with explicit opt-in origins configurable via `--allowed-origins <csv>` for separately hosted Web UIs.
