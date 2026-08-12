# ADR 0012: One loopback bridge shared by multiple MCP clients

- Status: accepted
- Date: 2026-08-12
- Owners: Layntra maintainers

## Context

Codex Desktop, Codex CLI, and ChatGPT can start separate stdio MCP processes at
the same time. Every Layntra process previously tried to listen on the fixed
Figma companion port `127.0.0.1:3846`. The second process received
`EADDRINUSE`, exited before completing MCP initialization, and surfaced only as
an incomplete MCP startup.

## Decision

The first Layntra MCP process to bind the configured loopback port is the
primary bridge. A later process that receives `EADDRINUSE` remains available as
a stdio MCP relay. It sends bounded tool commands to the existing primary over
the same loopback WebSocket controller protocol already used by local companion
controls.

The relay MUST:

- connect only to `127.0.0.1` and the configured Layntra port;
- require a WebSocket upgrade before sending a command;
- preserve the existing MCP tool schemas, validation, local-only policy, and
  no-hosted-fallback behavior;
- bound response frames and request timeouts;
- degrade status to `not_connected` when an older primary bridge does not return
  a disconnected-companion error within the short compatibility timeout;
- never start a second Figma auto-launch loop.

The primary remains the only process that owns the Figma WebSocket connections.
No new dependency, remote service, token, or arbitrary-code capability is
introduced.

## Alternatives considered

### Allocate a different port for each MCP process

Rejected because the Figma companion connects to one persisted port and could
not know which client should receive a command.

### Kill the existing bridge

Rejected because it would interrupt another active Codex or ChatGPT session and
could lose in-flight work.

### Run a separate operating-system daemon

Rejected for now because it adds installation, lifecycle, and recovery
complexity beyond the local reliability defect.

## Rollout and observation

A regression test starts two MCP processes against one port, verifies both can
initialize, and calls status through the relay. Startup logs distinguish
`bridge ready` from `bridge relay ready`.

## Rollback

Revert the relay client and the `EADDRINUSE` handling. Operators can temporarily
avoid the original failure by closing every other Codex or ChatGPT process that
owns port 3846 before starting Layntra.
