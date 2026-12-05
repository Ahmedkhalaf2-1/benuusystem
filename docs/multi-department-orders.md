# Phase 1 — Core System & Multi-Department Order Management

Status: implemented on branch `feature/ui-ux-overhaul` (not deployed, migration not run in production).

## 1. Audit summary (before Phase 1)

| Area | Found | Phase 1 action |
|---|---|---|
| Departments | Table `departments` (EMBROIDERY, COVERS, PRINTING, GARMENTS), one department per item, partner memberships with money/production/collections/settlement switches | **Extended**: `departments.kind` (5 operational kinds), two departments added, work-type access |
| Order items | `order_groups` with work kinds (DTF/vinyl paper, print/embroidery/heat press for others, raw materials), designs with fixed placement codes, sizes, item pricing, linear-meter + measured pricing | **Reused** as invoice items; added `service_type` + `specs` (snapshots) |
| Order creation | One transaction, idempotency key, backdating rules, advance + treasury attribution, department suggestion | **Reused**; new form posts to the same `createOrder` |
| Sizes | `order_group_sizes`, size-scoped production / ready / delivery | **Reused** per item (optional per service) |
| Placements | Codes in `order_group_designs.placements` (text[]) | **New** `order_item_placements` (stable ids, option FK, per-placement qty) — legacy designs untouched |
| Attachments / designs | None (no file storage at all) | **New** design archive + private storage |
| Invoice | PDF invoice, items + designs + sizes; edits audited in `audit_logs`, price ≥ paid, cost review flag | **Extended**: specs/placements/department in PDF, `order_revisions`, `invoices:edit` |
| Permissions | Per-user grants (deny by default), per-order visibility, partner role, department switches | **Extended**: 4 new permissions, role templates, work-type restriction |
| Costs | Draft vs booked cost rows, cost review & closing, supplier payables only when booked | **Reused** for paper upfront cost (draft row) |
| Tests | 43 files / 413 tests, real PostgreSQL | Baseline kept green; +5 files / +42 tests |

### Conflicting / ambiguous rules found
- «ملابس / منتج كامل» (GARMENTS) vs «تصنيع للغير»: mapped GARMENTS → MANUFACTURING kind (name unchanged).
- «كوفرات» (COVERS) is not one of the five departments: kept as is (kind NULL); its work is created with the classic form (`/orders/new?form=classic`).
- "Paper printing must retain its upfront supplier/material-cost requirement": no such rule existed in code. Implemented as a required supplier + amount stored as a **draft** cost row (not a payable until costs are closed) — see §6.
- Spec says sizes XS…XXL; the old quick-pick used 2XL. New form uses the configurable `SIZE` options (seeded XS–XXL); free labels still accepted.

## 2. Domain model

```
Order (one per customer job, one invoice, number + optional code)
 └─ OrderGroup = invoice item   department_id (one department) · service_type · specs (snapshot JSON)
     ├─ OrderGroupSize          (size breakdown)
     ├─ OrderItemPlacement      (placement option + optional qty; stable id)
     ├─ OrderDesignLink         (design archive files)
     ├─ OrderGroupOperation     (production step from the service config)
     └─ (production / ready / delivery / costs — unchanged)
OptionValue   configurable choices (category, code, labels, parent, active)
DesignAsset   archive file (sha256 content-addressed, never deleted)
OrderRevision invoice edit history (before/after JSON, totals, paid at change, who, when)
```

Service catalog (code, `src/lib/orders/services.ts`): EMBROIDERY · DTF · VINYL · SILKSCREEN · SUBLIMATION · HEAT_PRESS (Printing) · DTF_PAPER · VINYL_PAPER (Paper Printing, linear meter, upfront cost) · GARMENT (Manufacturing) · READY_PRODUCT · RAW_MATERIAL (Point of Sale). Option values are rows, not enums.

## 3. Migration `20261205090000_multi_department_orders`

Additive only. New columns are nullable / defaulted; new tables are empty except seeds.
Backfills: `departments.kind` for EMBROIDERY / PRINTING / GARMENTS; `order_groups.service_type` only where unambiguous (same rule as `legacyServiceType`). Seeds: «طباعة الورق», «نقاط البيع» (an owner department with that exact name is reused), 61 options.
Guards: unique (category, parent, normalized label); unique design link; kind/code/qty CHECKs.

Verified by `tests/integration/multi-department-migration.test.ts` on (a) a legacy-data database built from all previous migrations plus a sanitized fixture — every existing order, item, operation, payment, cost, membership, user and department row is byte-for-byte unchanged — and (b) a clean database. `prisma migrate diff` against the schema: empty.

Rollout: `npm run db:deploy` after a backup; no data step needed. Rollback: the app version before this branch ignores the new columns/tables.

## 4. Permissions

New grantable keys: `options:add` («+»), `options:manage` (settings), `invoices:edit` (change item prices / totals; needs `orders:edit` + `orders:view-prices`), `designs:manage` (archive).
Role templates (`src/lib/auth/role-templates.ts`): Manager, Department Manager, Technician, Accountant, Sales (STAFF); Partner (PARTNER); Admin = owner account. Templates set company permissions only — never departments, treasury, supplier balances, wages, reports or invoice editing.
Work-type access: `department_members.work_types`. A restricted membership (e.g. DTF technician) sees only those items, never department money/collections (enforced in `departmentGrants`, refused on save). Production writes and design file access follow the same filter.

## 5. Design archive & storage

Files: PNG/JPEG/WEBP/GIF/PDF, detected by magic bytes, ≤ 8 MB, stored at `UPLOAD_DIR/<sha[0:2]>/<sha>.<ext>` (immutable). Served only via `GET /api/designs/{id}/file` with `no-store`, `nosniff`, `CSP: sandbox`.
**Production setup**: `UPLOAD_DIR=/var/lib/benuuprint/uploads` (unit now has `StateDirectory=benuuprint`). **The backup script does not yet include this directory** — add it to backups before relying on the archive (ops follow-up).

## 6. Deferred integrations (Phase 2 / 3) — contracts only

> **Updated by Phase 2** ([inventory-production-delivery.md](inventory-production-delivery.md)):
> production/delivery by placement × size, garment links (`appliesTo` = item id
> or `clientKey`, never a position), POS stock movements, material requirements
> and paper material from inventory are implemented. Paper orders no longer
> create a draft cost row — the inventory receipt is the supplier obligation.
> Uploads are included in backups; the invoice PDF was visually inspected.

| Item | Phase 1 state | Deferred to |
|---|---|---|
| Production / delivery by item + placement + size | Placement ids exist; production still per item (+ size) | Phase 2 |
| Linking decoration items to the manufactured garments they're applied on | Separate items; physical-vs-operation note in UI | Phase 2 |
| POS stock deduction / inventory ledger | Product reference validated; **no stock movement is created** | Phase 2 |
| Material requirements per item | Not computed | Phase 2 |
| Paper supplier liability | Draft cost row; becomes payable only via existing cost closing | Phase 3 (accounting) |
| Refund / credit-note workflow for invoice reductions below paid | Refused (no workflow exists) | Phase 3 |
| Upload directory in encrypted backups | Documented only | Ops before go-live |
| Printable invoice visual QA | PDF generation verified (HTTP 200, `application/pdf`); layout not visually inspected (no renderer available locally) | Before go-live |
