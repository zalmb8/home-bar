# Home Bar App: Shared Agent Instructions

These rules apply to every coding agent working in this repository, whichever tool or model runs it.

## Public Repository & Privacy Hygiene

This repository, its git history, and all GitHub issues, PRs, comments, and uploaded screenshots are **public**. Never write personal data, live environment details, or secrets into any of them:

- **Use synthetic placeholders only** in code, tests, docs, PRs, and issues: `@example.com` / `@example.test` for emails, `.example` / `.invalid` for hosts, and synthetic images/fixtures for media tests.
- **Never commit or paste real values** for Co-Host or guest emails, live production domains, Railway project/service URLs, R2 bucket names or account IDs, client IP addresses, House Codes, Invite Links, OAuth client IDs, or API tokens (`hb_tok_*`).
- **No local machine paths or hostnames:** use repo-relative paths in committed files, PR bodies, and issue comments (never absolute home-directory paths or `.local` hostnames).
- **No real data in screenshots or fixtures:** never upload screenshots of a live or locally populated personal bar, real guest names/avatars, or real bottle/photo libraries to GitHub issues or PRs.
- **Redact live verification evidence:** when checking production (for example Railway headers, health checks, or logs), scrub real domains, IPs, cookies, and tokens before posting results in an issue or PR comment.
- **Keep local artifacts out of Git:** never stage `.env.local`, `.local-media/`, `.local-import/`, backup archives, or scratch dumps.

## Documentation & Rules Index

| Doc | When to read |
| :--- | :--- |
| [README.md](README.md) | Setting up, running the app or tests, or looking for a script or env var. |
| [docs/architecture.md](docs/architecture.md) | Changing domain rules, module boundaries, budgets or display sizes. |
| [docs/security.md](docs/security.md) | Touching credentials, sessions, API Tokens, rate limits or revocation. |
| [docs/operations.md](docs/operations.md) | Changing CI, deployment, the emergency CLI, backup, restore or the soak. |
| [docs/decisions/README.md](docs/decisions/README.md) | Before making or reversing an architectural choice. |
| `.claude/rules/*.md` | Before editing files matched by a rule's `paths` glob (Claude Code loads these automatically). |

- Update the living docs in the same PR as any code change to a documented invariant, env var, CLI script or operational behavior. A new or reversed architectural choice gets an ADR under `docs/decisions/`.
- **`home-bar-design-hub` is archived read-only:** use `wave-orchestrator` and GitHub Issues for ongoing work (do not use `epic-orchestrator` here).

## Work Tracking: GitHub Issues vs. `docs/plans/`

- **Parked work (any size) and single-PR work go in GitHub Issues:** one coarse issue per parked idea, and one issue per PR once active.
- **Coupled multi-PR work** (active now, 2+ PRs sharing seams or order) gets an ephemeral `docs/plans/<slug>.md`: read-only during parallel waves, its Decision Log updated between waves, and **deleted in the final PR** after its durable facts move into `docs/`, ADRs or `.claude/rules/`.
- Never commit a `docs/plans/` file for a parked backlog idea, and never link to `docs/plans/*.md` from permanent docs.

## Issue Label Guide

Give every GitHub issue you file exactly one type, one priority and one status label. Use only the labels below; don't create new ones.

| Group | Label | Use it when |
| :--- | :--- | :--- |
| Type | `bug` | Something is known to be broken. |
| Type | `enhancement` | It adds or improves a feature. |
| Type | `documentation` | Only docs or specs need to change. |
| Type | `test` | Test coverage is missing or weak. |
| Type | `hardening` | It makes something safer or sturdier, but nothing is known to be broken. |
| Priority | `priority:must-fix` | It is a security or privacy problem that has to be fixed before friends and family use the app. For example, it could expose personal information, leak a credential, or let someone see or do something they shouldn't. |
| Priority | `priority:should-fix` | It is a real problem, but people could start using the app without it. This includes problems with photos and uploads, unless they are also a security or privacy problem. |
| Priority | `priority:nice-to-have` | It is polish or tidying. Leaving it would not hurt anyone using the app. |
| Status | `status:ready` | An agent could start with what is written, without asking the maintainer anything. |
| Status | `status:needs-decision` | It needs a choice, or a check only the maintainer can make. State it as one clear question in the issue. |

- **Unsure between must-fix and should-fix:** choose `priority:must-fix` and say why in the issue. Wording such as "before production" does not make an issue must-fix by itself; judge it by the definition above.
- **Filing:** pass the labels when you create the issue, for example `gh issue create --label hardening --label priority:should-fix --label status:ready ...`.
- **Adding a finding to an existing issue:** check that its labels still fit. If one no longer does, replace it and say why in your comment. Never lower a priority; suggest that in the comment instead.

### Before You Fix an Issue

1. Check that each problem in the issue still exists on `main`. Some issues hold several findings, and some of those may already be fixed.
2. For a bug, write a test that fails the way the issue describes, then fix it.
3. If none of it still applies, add `verify:already-fixed` or `verify:not-reproduced`, comment with your proof, and stop. The maintainer closes the issue.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
