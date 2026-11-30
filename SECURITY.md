# Security policy

CarryBrain stores what your agents know and decides what they get to read, so we take reports seriously.

## Reporting a vulnerability

Please report it privately to **security@carrybrain.com**. Don't open a public issue or pull request for it.

Include what you found, the steps to reproduce it, and the version or commit. We will confirm we got it within 3 working days, keep you updated while we fix it, and credit you in the release notes if you'd like.

Please give us a reasonable time to fix it before you share details, and don't access, change or delete other people's data while testing. Test against your own self-hosted instance where you can.

## In scope

- The CarryBrain server in `app/`: the MCP endpoint (`/mcp`), the agent routes (`/agent/*`), the web UI and its API (`/api/*`), on both Node and Cloudflare Workers.
- Authentication and sessions: the admin password, hosted accounts (email and password, Google and GitHub sign-in, verify and reset links), session cookies, sign-in limits.
- Agent tokens: creation, hashing, signing, scope (read or write), revoking, routing to the right brain.
- Tenant isolation in hosted mode: one user reaching another user's brain, agents or backups.
- The save rules: a secret that gets stored, a planted instruction that reaches agents without being held, an agent save stored as written by the user.
- File sync (`carrybrain sync`, `packages/cli`): writing outside the repo, symlink tricks, breaking out of the marker block, sending a token to a server you didn't choose.
- Backups and restore: a restore that brings back a revoked token or a signed-out session, or a backup that leaks credentials.
- The web UI: XSS, CSRF, clickjacking, CSP bypasses.
- The hosted service at https://app.carrybrain.com, within the rules above.

## Out of scope

- Attacks that need control of the server, its `DATA_DIR`, or the Cloudflare account.
- Denial of service by volume, and missing rate limits that don't lead to a real attack.
- Findings in a self-hosted instance that come from its own configuration (for example `TRUST_PROXY` set without a proxy in front, or no HTTPS).
- What a connected agent does with facts it has been allowed to read.
- Reports from automated scanners without a working proof.
- Social engineering and physical attacks.

## Supported versions

Fixes go into the latest commit on `main` and the hosted service. Self-hosters should update to the latest `main`.
