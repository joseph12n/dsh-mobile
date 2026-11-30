# Security: threat model and audit process

This document is the working reference for security reviews. The reporting policy is in
[`SECURITY.md`](../SECURITY.md).

## What we protect

The PC runs DSH and the agent. A paired phone can read every session transcript, inject prompts,
answer tool approvals, run slash commands, read files inside the session workspace and manage
model providers. Compromise of a device token is therefore equivalent to control of the agent,
within DSH's permission model.

## Trust boundaries

| Boundary                                       | Who is trusted                     | What crosses it                      |
| ---------------------------------------------- | ---------------------------------- | ------------------------------------ |
| Loopback (`127.0.0.1:6768`)                    | Local processes and the PC browser | Pairing codes, the QR page, `/probe` |
| Tailnet (`https://<machine>.<tailnet>.ts.net`) | Devices in the same tailnet        | The PWA, `/health`, the WebSocket    |
| Device token                                   | One paired device                  | All contract actions                 |
| DSH permissions                                | The host user                      | Tool execution and approvals         |

The plugin never listens on the LAN and never opens a public port. `tailscale serve` is the only
supported publication path; `tailscale funnel` is out of scope and must not be used.

## Controls

- **Listener:** hardcoded `127.0.0.1` in `server.ts`.
- **Pairing:** 128-bit code, 10-minute TTL, single use, in memory, loopback-only page.
- **Tokens:** 32 random bytes, SHA-256 at rest, constant-time comparison, per-device revocation
  closes live sockets.
- **Transport:** TLS from Tailscale; the code travels in the URL fragment, not in a request.
- **Host/Origin:** HTTP Host allowlist (loopback + public origin) and WebSocket `Origin`
  validation.
- **Contract:** every action after `hello` requires a device; the frame schema is validated.
- **Limits:** 64 KiB frames, 600 frames/minute, 50 connections, 32 devices.
- **Files:** confined to the session workspace, with DSH's `workspaceFiles` as the final check.
- **Rendering:** DOMPurify with no `img`/`iframe`/`style`; links get `noopener`.
- **Headers:** CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy:
no-referrer`, minimal `Permissions-Policy`.
- **Supply chain:** lockfile, frozen installs, npm provenance, CodeQL, dependency review and
  Dependabot.

## Audit checklist

Run from the repository root:

```powershell
pnpm audit --audit-level high
pnpm test
pnpm typecheck
pnpm lint
pnpm build
pnpm smoke
```

Then probe the running host (with DSH open):

```powershell
# Loopback pages
(Invoke-WebRequest http://127.0.0.1:6768/health -UseBasicParsing).Content
(Invoke-WebRequest http://127.0.0.1:6768/pair -UseBasicParsing).StatusCode   # 200
(Invoke-WebRequest http://127.0.0.1:6768/probe -UseBasicParsing).StatusCode  # 200

# Unknown Host must be rejected
try {
  Invoke-WebRequest http://127.0.0.1:6768/health -Headers @{ Host = 'evil.example' } -UseBasicParsing
} catch { $_.Exception.Response.StatusCode.value__ }                              # 421

# Tailnet pairing page must be refused
(Invoke-WebRequest https://<machine>.<tailnet>.ts.net/pair -UseBasicParsing -SkipHttpErrorCheck).StatusCode # 403
(Invoke-WebRequest https://<machine>.<tailnet>.ts.net/probe -UseBasicParsing -SkipHttpErrorCheck).StatusCode # 403
```

For a WebSocket check, connect with `Origin: https://evil.example` and expect the handshake to be
rejected; connect with the same origin as the Host and expect `hello.ok`.

## Reviewing a change

1. Map the data flow. Does it add a route, a message, a file path or a new outbound request?
2. Check authentication: is the action after the `connection.device` gate?
3. Check input: does it validate with the protocol schema and bound sizes/counts?
4. Check paths: does it stay inside the session workspace, including symlinks?
5. Check rendering: does it reach `dangerouslySetInnerHTML` without `sanitizeMarkdown`?
6. Check secrets: no tokens, codes or API keys in logs, errors or the repository.
7. Add a regression test, then run the checklist above.

## Handling a finding

1. Create a **draft security advisory** in the repository (Security → Advisories). Do not open a
   public issue.
2. Reproduce it and record the evidence in the advisory.
3. Fix it in a PR that references the advisory; add a regression test.
4. Merge, bump the patch version and tag the release. The publish workflow attaches provenance.
5. Update the advisory with `patched_versions`, then publish it.
6. Add the advisory and the fix to the history below.

## History

All four advisories were fixed in **0.3.2** (2026-11-30) and published with their patched version.

| Date       | Area                                                 | Fix                                    | Advisory                                                                                               |
| ---------- | ---------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 2026-11-30 | Pairing page could mint codes for any tailnet client | Loopback-only `/pair` (#126)           | [GHSA-7mv9-2r5f-h5w6](https://github.com/joseph12n/dsh-mobile/security/advisories/GHSA-7mv9-2r5f-h5w6) |
| 2026-11-30 | Diagnostic probe exposed session IDs without auth    | Loopback-only `/probe` (#131)          | [GHSA-whxf-4hq6-3352](https://github.com/joseph12n/dsh-mobile/security/advisories/GHSA-whxf-4hq6-3352) |
| 2026-11-30 | Host and WebSocket Origin were not validated         | Host allowlist + `verifyClient` (#132) | [GHSA-q8rv-mqcg-7px5](https://github.com/joseph12n/dsh-mobile/security/advisories/GHSA-q8rv-mqcg-7px5) |
| 2026-11-30 | No CSP or clickjacking protection                    | Security headers (#129)                | [GHSA-w79v-3c9c-4xff](https://github.com/joseph12n/dsh-mobile/security/advisories/GHSA-w79v-3c9c-4xff) |
| 2026-11-30 | npm packages had no provenance                       | `--provenance` publish workflow (#130) | —                                                                                                      |
