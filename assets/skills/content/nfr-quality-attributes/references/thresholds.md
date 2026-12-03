# Default NFR thresholds

> Human-facing reference. **Not loaded at runtime** - the table the model uses is inlined in `../SKILL.md`.

## How the defaults are chosen

Two Spine fields decide the column: `project.stakes` (`internal` | `production` | `regulated`) and
`project.complexity` (`low` | `medium` | `high`). They are set at S-1.2 by `project-classifier`.

The point of a default is not to be right; it is to make the number **visible and arguable**. Every
default the model takes instead of a stated figure must land in `assumptions[]` with
`status: "unconfirmed"`, so S-9.2 surfaces it before baseline and a reviewer can overrule it in one edit.

## Reliability

| Metric | internal / low | production / medium | production / high | regulated |
| --- | --- | --- | --- | --- |
| Recovery time (RTO) | <= 8 h | <= 4 h | <= 1 h | <= 30 min |
| Data loss window (RPO) | <= 24 h | <= 4 h | <= 15 min | <= 5 min |
| Failed-request rate | <= 2 % | <= 1 % | <= 0.5 % | <= 0.1 % |
| Backup verification | monthly | weekly | weekly | daily |

## Availability

Measured per request over a 30-day window (successful requests / total requests); announced maintenance leaves the
denominator. Reference conversion over 30 days: 99.0 % is about 7.2 h of downtime, 99.5 % about 3.6 h, 99.9 % about 43 min.
The target is chosen by the cost of the next nine, never 100 %; start loose and tighten later.

| Metric | internal | production | regulated |
| --- | --- | --- | --- |
| Monthly availability (successful requests / total requests) | >= 99.0 % | >= 99.5 % | >= 99.9 % |
| Planned maintenance window | <= 4 h/month, off hours | <= 2 h/month, 48 h notice | <= 1 h/month, 7 days notice |

## Performance

| Metric | internal / low | production / medium | production / high |
| --- | --- | --- | --- |
| p95 response time (interactive) | <= 3 s | <= 2 s | <= 1 s |
| p99 response time (interactive) | <= 6 s | <= 4 s | <= 2 s |
| p95 latency (long-running job) | <= 5 min | <= 2 min | <= 60 s |
| Concurrent users | >= 50 | >= 500 | >= 5000 |
| Throughput (writes/min) | >= 30 | >= 300 | >= 1000 |

**Never fold a long-running job into the interactive budget.** An AI generation step or a document render
is seconds-to-minutes work; holding it to a 1 s p95 produces a requirement nobody can meet and everybody
ignores, which is worse than no requirement.

## Usability

Usually descriptive, but these are worth quantifying when the domain allows:

| Metric | Typical default |
| --- | --- |
| Accessibility conformance | WCAG (latest W3C recommendation, currently 2.2) level AA; level A at minimum for internal |
| Supported viewport width | >= 360 px |
| Time for a new user to finish the primary task unaided | <= 10 min |
| Supported languages | the product's own UI language(s), listed explicitly |

## Security, maintainability, portability

Defaults are FlintFlow choices, not values set by a standard: a measurement standard lists measures but gives no thresholds.
Security level by stakes: internal L1, production L2, regulated L2 plus L3 for sign-in, authorisation and payment or key flows
(the OWASP verification standard leaves the choice to the organisation; with a small budget write "L1 first, L2 the target").
Do not cite chapter or requirement ids.

| Category | Metric | internal | production | regulated | Verified by |
| --- | --- | --- | --- | --- | --- |
| security | ASVS level met | L1, 100 % | L2, 100 % | L2 + L3 key flows, 100 % | Checklist with evidence, SAST/DAST, code review |
| security | Critical or High vulnerabilities unfixed at release | 0 | 0 | 0 | Dependency scan, DAST on the release build |
| security | Transport encryption | TLS >= 1.2 | TLS >= 1.2 | TLS >= 1.2 with HSTS | TLS configuration scan |
| security | Privileged sign-in | length rule + leaked-password blocklist | MFA for admins | MFA for every privileged role | Functional test, identity provider config review |
| security | Audit log retention | 90 days | 12 months | sector rule, >= 12 months | Retention check, log sample |
| security | Penetration test | not required | once before release | before release and yearly | Test report |
| maintainability | Automated test coverage of new or changed code | >= 60 % | >= 70 % | >= 80 % | CI coverage report |
| maintainability | Lint and type errors at merge | 0 | 0 | 0 | CI blocks merge |
| maintainability | Urgent fix to running environment | <= 1 working day | <= 4 h | <= 1 h | One rehearsal, commit to running |
| maintainability | Operations runbook | none | exists | exists and reviewed | Existence check, review |
| portability | Supported browsers | 2 latest Chrome/Edge | add Firefox, Safari | same as production | Automated browser matrix |
| portability | Mobile OS (only with a mobile app) | iOS/Android N-1 | N-2 | N-2 | Device or emulator matrix |
| portability | Clean-machine setup time | <= 1 h from README | <= 30 min, one command | <= 30 min, one command, restore guide | Run on a fresh environment |
| portability | Data export | none | open format (CSV/JSON) | open format, enough to switch vendor | Functional test |

Security is a quality attribute: write it to `nfrs[category=security]`, never to `other` or the common requirements.
Legal regimes are named only (with "legal counsel must confirm"); details belong to the constraints skill.

## Domain-specific (`other`)

| Metric | When it applies | Typical default |
| --- | --- | --- |
| Personal data retention after deletion request | any product holding personal data | <= 30 days |
| Cost ceiling per AI-assisted action | products that resell model calls | stated in credits, from the pricing model |

## Sources

Product-Brief-to-SRS-Phases.md §6.4 (S-6.1…S-6.5) and §7.2; the `nfr_missing_number` red rule in
`src/modules/spine/deterministic-check.ts` is what enforces "reliability, availability and performance carry a number".
