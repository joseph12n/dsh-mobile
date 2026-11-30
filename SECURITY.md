# Security policy

## Supported versions

Only the latest published version of `@deepseekharness-mobile/companion` and the matching
`@deepseekharness-mobile/protocol` receive security fixes. Older versions are not supported.
Upgrade with:

```powershell
dsh plugin --profile <name> add @deepseekharness-mobile/companion
```

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting:

<https://github.com/joseph12n/dsh-mobile/security/advisories/new>

Include the affected version, the operating system, the Tailscale topology and a minimal
reproduction. You will get an acknowledgement within 72 hours. We coordinate the fix, the
release and the public advisory before disclosing anything.

## Scope

The plugin runs inside DSH and can read sessions, inject prompts, answer approvals, run slash
commands, read workspace files and manage model providers. **A paired device is a
high-privilege client.**

In scope:

- Authentication or pairing bypasses, token leakage or replay.
- Cross-origin, DNS-rebinding or Host-header attacks against the loopback listener.
- Path traversal outside the session workspace or file-read amplification.
- XSS, CSP bypasses or clickjacking in the PWA or the pairing page.
- Supply-chain issues in the published packages or the release workflow.

Out of scope:

- A compromised tailnet device or a shared tailnet. The tailnet is the trust boundary.
- A user approving a destructive action, or DSH's own permission model.
- Denial of service from a device that is already paired.
- Direct LAN access: the listener is loopback-only by design.

## Security model in one screen

- The listener binds `127.0.0.1`; `tailscale serve` publishes it on the tailnet with TLS. Do not
  use `tailscale funnel`.
- Pairing codes are 128 bits, single use, expire in 10 minutes, and are only issued to loopback
  Host requests. The QR link still points at the tailnet name.
- Device tokens are 32 random bytes, stored only as a SHA-256 hash, and revoked per device.
- HTTP rejects Hosts that are neither loopback nor the configured public origin (`421`); the
  WebSocket rejects browser origins that do not match the host.
- The PWA carries a CSP with no framing and no inline scripts; `/pair` and `/probe` are
  loopback-only.
- The tailnet is the trust boundary: anyone who can reach the tailnet URL and obtain a pairing
  code can control the agent. Do not share the tailnet or the PC.

## Audit process

The checklist and the threat model live in [`docs/security.md`](docs/security.md). In short:

1. Review the data flow: listener, HTTP routes, WebSocket contract, pairing, tokens, files,
   markdown and providers.
2. Run the automated checks: `pnpm audit --audit-level high`, `pnpm test`,
   `pnpm typecheck`, `pnpm lint`, `pnpm build` and `pnpm smoke`.
3. Probe the live listener for Host/Origin enforcement and loopback-only pages.
4. Add a regression test for every fix.
5. Open a **private** security advisory, fix it in a PR, release the patch and publish the
   advisory with the patched version.
