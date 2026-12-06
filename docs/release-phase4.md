# Release candidate — Benuuprint ERP Phases 1–4

Branch `feature/ui-ux-overhaul`. Phase 4 builds on `d20fa93` (Phase 3).
**Nothing in this document has been run against production.** Production
deployment needs the owner's explicit approval.

Related: [dashboards-and-reporting.md](dashboards-and-reporting.md),
[financial-accounting.md](financial-accounting.md),
[inventory-production-delivery.md](inventory-production-delivery.md),
[multi-department-orders.md](multi-department-orders.md),
[deployment-runbook.md](deployment-runbook.md), [backup-restore.md](backup-restore.md),
[user-guide-ar.md](user-guide-ar.md).

## 1. Source of the requirements

The original 20-section «Benuuprint ERP Modification Requirements» document
is **not in the repository**. The matrix below is built from its section
titles (as listed in the Phase 4 brief), the Phase 1–4 briefs and the
implemented code and tests. Where a requirement's exact wording would be
needed to judge completeness, the status says so.

## 2. Requirements traceability matrix

Status legend: **V** implemented & verified (code + automated test),
**V\*** implemented, verified partly by inspection, **P** partial,
**D** explicitly deferred, **A** needs owner / accountant approval.

| # | Section | Implementation | Evidence (tests) | Limitations | Status |
|---|---|---|---|---|---|
| 1 | General system structure (one app, departments, Arabic RTL, mobile) | Next.js app, `departments` table (5 operational kinds + legacy «كوفرات»), RTL layout, PWA manifest | `departments.test.ts`, `multi-department-migration.test.ts`, `theme.test.ts` | — | V |
| 2 | Dashboard system | Unified `/dashboard` with scope / period / work-type filters, KPIs with drill-down, money, inventory, department comparison, charts | `dashboard.test.ts` (15 tests, 27 scenarios) | Charts are simple server-rendered bars (no zoom / interactive tooltips beyond native hover) | V |
| 3 | New Order Management | Multi-department invoice builder, dynamic options, sizes, placements, designs, garment links, backdating | `multi-department-orders.test.ts`, `order-items.test.ts`, `order-flexibility.test.ts`, `item-relationships.test.ts` | — | V |
| 4 | Supplier and inventory rules | Purchase request ≠ obligation; receipt = obligation; one payable per supplier | `inventory.test.ts`, `financial-accounting.test.ts` | Supplier advances (before any obligation) not supported | V / A |
| 5 | Inventory Management | Products, balances, moving average cost, reservations, requirements, procurement, returns, reversals | `inventory.test.ts`, `production-delivery.test.ts`, `dashboard.test.ts` #9–10 | Procurement list limited to the latest 200 rows (existing) | V |
| 6 | Production Workflow | Per-item workflow stages, gates, placement × size production, handovers | `production-delivery.test.ts`, `placement-delivery-and-contracts.test.ts`, `production.test.ts` | — | V |
| 7 | Piece Delivery | Partial / full customer delivery, completing date, no double counting of linked garments | `production-delivery.test.ts`, `invoice-deliveries.test.ts` | — | V |
| 8 | Payment Collection | Receipts allocated to invoices, advances, credit, refunds, voids | `financial-accounting.test.ts`, `finance.test.ts`, `phase4-followups.test.ts` | — | V |
| 9 | Expenses | Categories, departments, fixed, capital, pay now / later, attachments, allocation | `financial-accounting.test.ts`, `finance.test.ts` | No depreciation | V / A |
| 10 | Attendance | (Existing worker workdays kept; a full attendance module is out of scope) | — | — | D |
| 11 | Orders Management | Lists with states, departments, work types, period filters; edit, cancel, archive, visibility | `orders.test.ts`, `dashboard.test.ts` #7/18 | — | V |
| 12 | Cost Tracking | Cost workspace, inventory postings, closing review, shared-cost allocation, duplicates | `costs-work-kinds.test.ts`, `financial-accounting.test.ts` | — | V |
| 13 | Accounting | Department profitability, monthly closing (review + final close + reopen), budget, allocation, treasury | `monthly-closing.test.ts`, `financial-closing-security.test.ts`, `financial-accounting.test.ts`, `phase4-followups.test.ts` | Management figures only; full-delivery recognition | V / A |
| 14 | Additional modules (design archive, settings, options, presets) | Existing modules | `options-and-designs.test.ts` | — | V |
| 15 | DTF Orders Tracking | `/dtf` with all listed columns, filters, totals, CSV, permissions | `production-delivery.test.ts` (DTF tracking) | Reference Excel file unavailable: no Excel-equivalence claimed | V / P |
| 16 | Users and Permissions | Permission catalogue, role templates, department / work-type memberships, partners | `staff-access.test.ts`, `department-permissions.test.ts`, `dashboard.test.ts` #19–22 | — | V |
| 17 | Cross-module integration | Inventory → costs → profit → closing; collections → treasury; supplier payments | `financial-accounting.test.ts`, `dashboard.test.ts` #12–14, #26–27 | — | V |
| 18 | Acceptance Tests | §3 below | — | Original text unavailable (reconstructed) | V\* |
| 19 | Technical requirements | PostgreSQL / Prisma / Next.js, server-side authorization, idempotency, audit, backups | full suite, `backup-uploads.test.ts`, `backup-restore-phase4.test.ts` | — | V |
| 20 | Developer implementation rules | Additive migrations, no data loss, tests not weakened | migration tests; Phase 4 adds **no** migration | — | V |

## 3. Acceptance scenarios

The eleven original acceptance scenarios are reconstructed from the briefs
(the original wording is not in the repository):

| # | Scenario | Result | Test |
|---|---|---|---|
| 1 | GHE invoice: 100 hoodies × 500 + 100 embroidery × 20 + 100 DTF × 50 = 57,000, one invoice, three departments, counted once | Pass | `multi-department-orders.test.ts`, `dashboard.test.ts` "1–2" |
| 2 | Department revenue per item, never the whole invoice | Pass | `dashboard.test.ts` "3, 11, 14, 16", `financial-accounting.test.ts` |
| 3 | Procurement: requirement → purchase request → partial / full receipt → supplier obligation | Pass | `inventory.test.ts`, `financial-accounting.test.ts` |
| 4 | Production by placement and size with garment handovers; partial / final delivery; final delivery date | Pass | `production-delivery.test.ts` |
| 5 | GHE costs 48,360 → gross profit 8,640 (15.16 %) | Pass | `financial-accounting.test.ts` |
| 6 | Collection 20,000 of 57,000 → 37,000 outstanding; receivable not cash | Pass | `financial-accounting.test.ts`, `dashboard.test.ts` "12, 13, 24" |
| 7 | Supplier 42,000 obligation, 10,000 paid → 32,000; cash moves once | Pass | `financial-accounting.test.ts`, `dashboard.test.ts` "12, 13, 24" |
| 8 | Monthly accounting: delivery recognition, expenses, allocation, close / reopen, late entries refused | Pass | `monthly-closing.test.ts`, `financial-closing-security.test.ts` |
| 9 | DTF tracking: sales vs internal consumption, supplier figures, permissions | Pass | `production-delivery.test.ts` |
| 10 | Permissions: technician / partner / staff isolation, no money leaks | Pass | `department-permissions.test.ts`, `dashboard.test.ts` "19", "20, 21" |
| 11 | Dashboards reconcile with source reports and drill-downs | Pass | `dashboard.test.ts` "7, 18", "3, 11, 14, 16" |

Phase 1–3 acceptance scenarios remain in their test files and all pass.

## 4. Decisions needing owner / accountant approval

Unchanged from Phase 3 unless noted; none was silently changed.

1. **Revenue recognition — full delivery only.** Effect: an order delivered
   90 % in March and 10 % in April has all its revenue and costs in April;
   March shows the work as invoiced sales and work in progress, not revenue.
   Collections are never revenue.
2. **Supplier advances** (paying before any obligation exists) are not
   supported. Assessment: the supplier-credit ledger (`supplier_credit_entries`,
   kinds APPLY / REFUND) could hold an `ADVANCE` kind (cash out, credit to the
   supplier, applied later to obligations) without changing existing payables,
   but it changes treasury and payable reports. **Proposed workflow** (not
   enabled): «دفعة مقدمة لمورد» → cash out from an account, supplier credit
   up; later obligations settled from that credit (no second cash movement);
   unused advance refundable. Needs owner approval.
3. **General expense allocation**: default proposal «by department revenue of
   the month»; every allocation shows its basis before confirmation; closed
   months are never re-allocated.
4. **Department labour (changed in Phase 4, data-based, not a policy):**
   labour recorded on a specific item (`worker_work_logs.order_group_id`) now
   goes to that item's department; labour recorded on a multi-department
   order without an item stays «غير موزع» and visible. No rule was invented.
5. **Negative treasury balances** stay allowed (shown in red with a link to
   the account's transactions; never hidden in totals).
6. **Monthly closing permission (changed in Phase 4):** an account granted
   `periods:close` (which already requires department profit, expenses view
   and treasury view) can now read and perform the closing. Owner approval:
   that account sees aggregate labour and amounts owed to workers in the
   closing figures (no per-worker wages).
7. **Credit notes** remain audited invoice revisions with an explicit refund /
   credit decision — not separately numbered credit-note documents. The
   system is **not** a statutory or tax-compliant invoicing platform.
8. **Equipment**: capital purchases stay out of operating results; **no
   depreciation** policy is defined or computed.
9. **DTF reference Excel** is unavailable: the screen implements the listed
   columns; exact Excel equivalence is unverified.

## 5. Deployment runbook (do not execute without approval)

The established mechanism is `deploy/deploy.sh` (see
[deployment-runbook.md](deployment-runbook.md) §9–10). Steps for this release:

### 5.1 Before
1. Read-only checks on the VPS: `systemctl status benuuprint postgresql caddy`,
   free disk (`df -h`), `npx prisma migrate status` from the current release.
   Production last recorded **11 applied migrations**; this release has
   **19** — expect **8 pending** (`20261122090000_work_kinds_costs_review` …
   `20261226090000_financial_accounting`). Phase 4 adds none. Stop if the
   server reports anything else.
2. Environment (`/etc/benuuprint/benuuprint.env`, unchanged variables):
   `DATABASE_URL`, `PORT`, `UPLOAD_DIR` (must exist and be backed up),
   optional `SESSION_COOKIE_SECURE` (leave unset). Backup env
   (`/etc/benuuprint/backup.env`): `BACKUP_RECIPIENT_CERT`, `BACKUP_DIR`,
   `BACKUP_KEEP_DAYS`, `BACKUP_RCLONE_REMOTE` (**set it — see §6**),
   `BACKUP_HEALTHCHECK_URL`, `UPLOAD_DIR`.
3. Manual pre-deploy backup (in addition to the one `deploy.sh` takes):
   `sudo -u benuuprint /opt/benuuprint/current/deploy/backup.sh` — it dumps the
   database **and** the uploads (design files + financial attachments),
   encrypts both, and copies them off-server when rclone is configured.
4. Rehearsal (recommended, as done for `8c96a68`): restore that backup into a
   scratch database with `restore-drill.sh` (`KEEP_RESTORED=true`), run
   `prisma migrate deploy` against the scratch copy, then `npm run db:check`
   against it. Drop the scratch database afterwards.

### 5.2 Deploy
`sudo /opt/benuuprint/current/deploy/deploy.sh feature/ui-ux-overhaul`
(fetch → new release directory → `npm ci` + build while the old version
serves → backup → stop → `prisma migrate deploy` → switch symlink → start →
health check; automatic switch back if unhealthy within 60 s).

### 5.3 After
- `curl -fsS http://127.0.0.1:$PORT/api/health`, security headers, 401 on
  `/api/reports/overview` signed out (runbook §8).
- Smoke tests as owner: dashboard (all departments, one department, each
  period), orders list drill-downs, a new multi-department order (then archive
  it), `/reports`, `/accounts/departments`, `/treasury`.
- Reconciliation (read-only SQL / screens):
  - inventory: `reconcileBalances()` returns nothing (balances = Σ movements);
  - inventory → costs: «القفل النهائي» shows no unposted movements (or lists
    them for review — never posts silently);
  - department profitability shows ✓ reconciliation for the current and the
    previous month;
  - treasury account balances equal the figures before the deploy (no money
    movement is created by a migration);
  - row counts of `order_payments`, `outgoing_payments`, `orders` unchanged.
- Staff: sign in as one staff and one partner account; confirm no money is
  shown where it shouldn't be.

### 5.4 Rollback & recovery
- Unhealthy start: `deploy.sh` switches back automatically.
- **The 8 pending migrations are additive** (new tables, columns, enum values,
  CHECK constraints, back-filled rows) — the previous release can run on the
  migrated schema, so a code-only rollback is possible **for the app code**.
  However, data written by the new release (inventory, receipts, credits,
  supplier payments, closes) is invisible to the old code and the old code
  does not enforce the new rules (e.g. closed months). If a rollback must last
  more than a short incident window, restore the pre-deploy backup instead
  (backup-restore.md §6) — this loses entries made after the deploy, so decide
  with the owner.
- Never `prisma migrate reset`, `migrate dev` or `db push` on production.

## 6. Backups — off-server recommendation

`backup.sh` keeps encrypted dumps and uploads archives in
`/var/backups/benuuprint` and copies them off-server **only when
`BACKUP_RCLONE_REMOTE` is set**. If it is not set on the VPS, every backup is
on the same machine as the database: a lost server loses both. Configure an
rclone remote (another server over SFTP, or an S3-compatible bucket) before
the release, keep ≥ 30 days plus one backup per month, and keep the private
key off the server (backup-restore.md §2–3).

## 7. Known limitations (release)

- Management accounting only: no VAT / tax, statutory statements or
  depreciation; full-delivery revenue recognition.
- Supplier advances unsupported (approval needed).
- Attendance module deferred.
- DTF tracking not verified against the (unavailable) reference Excel.
- Original 20-section requirements document not in the repository (§1).
- Procurement list / CSV show the latest 200 purchases.
- Online-first PWA: no offline writes (by design).
