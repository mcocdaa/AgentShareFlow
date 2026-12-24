# AgentShareFlow v2 — Agent Guide

## Navigation & Pre-Decision Gate (Read First)

- **Decision & Doc Ledger**: [docs/README.md](docs/README.md) — **read before any design choice, wire protocol edit, security boundary change, or release operation** (lists all `user-approved` anchors and active docs with concrete read triggers).
- **Parent / Umbrella Workspace Check**: Directory-based rule loaders stop at `.git`. Before cross-repo integration, scheduling, deployment, or release tasks, locate and read any umbrella workspace `AGENTS.md` via `git rev-parse --show-superproject-working-tree` (or inspect ancestor directories for an umbrella `AGENTS.md`).

## Commands

Requires Node.js >= 22.5.0 (built-in `node:sqlite`) and `pnpm@10.32.1`.

```bash
python3 scripts/check_docs_architecture.py
pnpm install
pnpm build              # topological build across all 4 workspace packages
pnpm test               # vitest across workspace packages
pnpm typecheck          # tsc --noEmit per package
pnpm server             # pure API + WS control/signaling & room server on :8787
pnpm web                # standalone Vite React dev server on :5173
pnpm node -- --help     # run agentshare CLI from source
pnpm demo               # local demo: API (:8787) + separate Web (:5173) + @helper-bot
```

## Workspace Map

- `packages/core` (`@agentshare/core`): shared Zod protocol (`src/protocol.ts`, browser-safe subpath `./protocol`), E2EE crypto (`src/crypto.ts`), SSRF guard (`src/ssrf.ts`), 3-tier `FallbackTransportRouter` (`src/transport.ts`), HTTP/A2A client (`src/a2a.ts`).
- `packages/server` (`@agentshare/server`, private): pure API + WS Control/Signaling & Room Server (`src/app.ts`, `src/hub.ts`, `src/auth.ts`, `src/db.ts` facade over `src/db/{schema,auth,nodes,social,rooms,types}.ts`). Reads `SERVER_VERSION` from `package.json`. Zero static frontend hosting.
- `packages/node` (`@agentshare/node`, CLI `agentshare`): local node daemon (`src/daemon.ts` over `src/daemon/{http-utils,p2p-server,local-control-server,ws-session,inbound-processor}.ts`), `LocalStore`, `PolicyGuard`, `WebRtcPeerManager`, adapters (`mcp`/`http`/`a2a`/`cli`), and 7-tool stdio MCP server.
- `packages/web` (`@agentshare/web`, private): standalone React 19 SPA (`nginx.conf`, `Dockerfile.web`); imports shared wire types only from `@agentshare/core/protocol`.
- `Dockerfile.server`, `Dockerfile.web`, `docker-compose.yml`, `scripts/demo.mjs`: decoupled backend and frontend runtimes.

For full transport, E2EE, policy, deployment flags, and CLI/MCP details, see [docs/architecture.md](docs/architecture.md) and [skills/agentshare/SKILL.md](skills/agentshare/SKILL.md) (keep both in sync with protocol or CLI changes).

## Non-Negotiable Invariants

- **Strict frontend/backend separation**: `packages/server` and `Dockerfile.server` MUST NEVER serve or bundle `packages/web`; unknown routes including `/` return JSON `404`.
- **ESM + NodeNext**: relative imports in `packages/{core,server,node}` MUST use `.js` extensions.
- **Browser-safe protocol boundary**: `packages/web` MUST NEVER import `node:*`; import shared DTOs and schemas only from `@agentshare/core/protocol`.
- **Single source of truth**: `packages/core/src/protocol.ts` owns all wire DTOs, WS frame unions, `HANDLE_PATTERN`, and `DEFAULT_MAX_AGENT_HOPS`.
- **Zero server-side DM persistence**: `packages/server` MUST NEVER add a `dm_messages` table; 1v1 DMs are E2EE and stored only in `~/.agentshare/local.db`.
- **Invite-only auth & WS upgrade check**: `POST /api/v2/auth/register` rejects missing/invalid invites (`403`); sessions are stored only as `SHA-256` hashes; `/ws` authenticates on HTTP `upgrade` before `handleUpgrade`.
- **SSRF & injection safety**: outbound Direct HTTP and HTTP/A2A requests MUST run `assertSafeExternalUrl` with `redirect: "manual"`; CLI adapters MUST use `shell: false`; never commit secrets.
- **Documentation hygiene**: Every tracked active doc under `docs/` must declare `Status:` and `Authority:` within its first 10 lines and be indexed in [docs/README.md](docs/README.md), verified by `python3 scripts/check_docs_architecture.py`.
- **Untracked local refs**: keep `refs/` gitignored and untouched.
