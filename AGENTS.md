# Home Bar App: Shared Agent Instructions

These rules apply to every coding agent working in this repository, whichever tool or model runs it.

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
