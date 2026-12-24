# AgentShareFlow Documentation & Decision Ledger

Single entry point for all binding user decisions and active architecture, skill, and policy documents in AgentShareFlow v2. Read this ledger before proposing architecture changes, modifying wire protocols, or altering deployment workflows.

## User-Approved Anchors (`Authority: user-approved`)

Binding decisions approved by the owner. Never override silently; surface tradeoffs and obtain explicit approval before changing any row.

| Domain | Binding Decision / Anchor | Scope | Date | Canonical Doc |
| --- | --- | --- | --- | --- |
| Separation | Strict frontend/backend separation: `@agentshare/server` and `Dockerfile.server` never serve or bundle `@agentshare/web`; unknown routes including `/` return JSON `404`. | `packages/server`, `packages/web`, Dockerfiles | 2026-12-14 | [architecture.md](architecture.md#part-i-user-design) |
| DM Privacy | Zero server-side DM persistence: `@agentshare/server` must never add a `dm_messages` table; 1v1 DMs are E2EE and persisted solely in `~/.agentshare/local.db`. | `packages/server`, `packages/node` | 2026-12-14 | [architecture.md](architecture.md#part-i-user-design) |
| Protocol SSoT | `packages/core/src/protocol.ts` (`@agentshare/core/protocol`) owns all wire DTOs, WS frame unions, `HANDLE_PATTERN`, and `DEFAULT_MAX_AGENT_HOPS`; `@agentshare/web` never imports `node:*`. | All 4 workspace packages | 2026-12-14 | [architecture.md](architecture.md#part-i-user-design) |
| Auth & WS | Invite-only registration (`403` without valid invite); session tokens stored only as `SHA-256` hashes; `/ws` authenticates on HTTP `upgrade` before `handleUpgrade`. | `packages/server` | 2026-12-14 | [architecture.md](architecture.md#part-i-user-design) |
| SSRF & Shell | Outbound Direct HTTP and HTTP/A2A run `assertSafeExternalUrl` with `redirect: "manual"`; CLI adapters run with `shell: false`; local control API binds `127.0.0.1` only. | `packages/core`, `packages/node` | 2026-12-14 | [architecture.md](architecture.md#part-i-user-design) |
| CI vs CD | Push/PR CI runs fast build/test/typecheck, `docker compose config -q`, and doc guard only; decoupled Docker builds, container smoke, GHCR publish, npm publish, and GitHub Releases run solely in `release.yml`. | `.github/workflows/` | 2026-12-24 | [../.github/workflows/ci.yml](../.github/workflows/ci.yml) |

## Active Docs Routing Table

Every tracked active design, skill, and policy document must appear here with a concrete task-driven read trigger.

| Document | Status | Authority | When to Read (Trigger) |
| --- | --- | --- | --- |
| [architecture.md](architecture.md) | `active` | `mixed (Part I user-approved; Part II ai-derived)` | Before changing frontend/backend separation, 3-tier P2P transport, E2EE DM crypto, mention loop-breaker, Local Policy Guard, or MCP tools. |
| [../skills/agentshare/SKILL.md](../skills/agentshare/SKILL.md) | `active` | `ai-derived` | Before modifying `agentshare` v2 CLI commands, flags, or any of the 7 MCP tool schemas. |
| [../README.md](../README.md) | `active` | `ai-derived` | Before changing Quickstart steps, Docker Compose env vars, or English user-facing setup instructions. |
| [../README_CN.md](../README_CN.md) | `active` | `ai-derived` | Chinese mirror of Quickstart and deployment docs; update in lockstep with [../README.md](../README.md). |
| [../SECURITY.md](../SECURITY.md) | `active` | `user-approved` | Before updating vulnerability reporting procedures or supported security scopes. |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | `active` | `ai-derived` | Before altering contributor workflow, PR requirements, or release guidelines. |
| [../AGENTS.md](../AGENTS.md) | `active` | `user-approved` | Always-loaded coding agent guide: workspace map, commands, and non-negotiable invariants. |

> **Legacy archive**: Pre-v2 code and specifications are preserved at git tag `archive/v0.2-legacy`.
