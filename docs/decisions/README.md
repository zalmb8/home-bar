# Architecture Decision Records

| ID | Title | Status | Applies To |
| :--- | :--- | :--- | :--- |
| [ADR-0001](ADR-0001-tech-stack-hosting-and-portability.md) | Tech stack, hosting and data portability | Accepted | `Dockerfile`, `docker-compose.yml`, `src/db/`, `src/lib/media/`, `scripts/` |
| [ADR-0002](ADR-0002-auth-sessions-and-api-tokens.md) | Authentication, sessions and API Tokens | Accepted | `src/modules/access/`, `src/app/auth/`, `src/app/enter/` |
| [ADR-0003](ADR-0003-media-pipeline-and-gated-delivery.md) | Media pipeline and gated delivery | Accepted | `src/modules/media/`, `src/lib/media/`, `src/modules/catalog/photo-service.ts` |
| [ADR-0004](ADR-0004-api-conventions-errors-and-promotion-sync.md) | API conventions, errors and Promotion Mode sync | Accepted | `src/lib/`, `src/app/api/v1/`, `src/modules/promotion/` |

`MUST` and `MUST NOT` are binding. To change one, edit the ADR in the same pull request as the code.
