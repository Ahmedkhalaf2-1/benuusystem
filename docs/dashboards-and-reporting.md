# Phase 4 — Unified dashboard, reports & exports

Status: implemented on `feature/ui-ux-overhaul` (after Phase 3 `d20fa93`).
Management figures only — **not** statutory, tax or IFRS statements.

## 1. Architecture

```
/dashboard?scope=<all|departmentId>&range=<today|week|month|prev|custom>&from&to&work=<serviceType>
        │
        ▼
dashboard-service.getDashboard(db, actor, {scope, range, workType})   (read-only)
  ├─ order KPIs ........ count(where) — where = orderListFilter / departmentListFilter
  │                      (the SAME function the drill-down list uses)
  ├─ items / workload .. one SQL pass over the scope's open items, grouped by unit
  ├─ production ........ production_ready / stage progress / deliveries / handovers by business date
  ├─ department panels . workflow stages, placements, sizes, garment handovers, material requirements
  ├─ money ............. management-accounting (department profitability), treasury,
  │                      receivables, overdue, supplier accounts, credits — Phase 3 services
  ├─ inventory ......... inventory-service (products, requirements, purchases, movements)
  └─ departments ....... per-department operations + the profitability lines + «غير موزع»
```

Nothing is stored, cached or estimated. Viewing a dashboard writes no row
(no ledger entry, no audit, no snapshot) — tested by hashing every financial
table before and after (`tests/integration/dashboard.test.ts`, test 26/27).

### Files

| Concern | File |
|---|---|
| Date filters (Cairo dates, presets, custom) | `src/lib/dashboard/range.ts` |
| One definition of every order state (KPI = drill-down) | `src/server/services/order-filters.ts` |
| Orders list filter (scope + state + department + work type + search) | `orderListFilter` in `src/server/services/order-service.ts` |
| Department orders list filter | `departmentListFilter` in `src/server/services/department-service.ts` |
| Dashboard service | `src/server/services/dashboard-service.ts` |
| Dashboard page | `src/app/(app)/dashboard/page.tsx` |
| Charts (server-rendered, no library) | `src/components/dashboard/charts.tsx` |
| Remembered filters (cookie `benuu_dash`, per device) | `src/components/dashboard/remember-filters.tsx` |
| Operational CSV exports | `src/server/services/operational-export-service.ts`, `GET /api/exports/operations/{kind}` |
| Shared CSV writer (BOM, CRLF, formula-injection guard) | `src/lib/csv.ts` |
| Reports hub | `src/app/(app)/reports/page.tsx` |

## 2. Scopes and access

| Account | Scopes offered | Mode | What it sees |
|---|---|---|---|
| Owner | «جميع الأقسام» + every department that is active or has items (legacy «كوفرات» included, marked «قديم») | company | Everything |
| Staff with `orders:view` | same list | company | Orders within their order visibility; money only with its own permission |
| Department member without `orders:view` (technician, department manager without company access) | their granted departments | member | The department's own items (limited to the grant's work types) |
| Partner | their granted departments | member | Same; money only with the membership money switch (item work value, never the invoice) |
| No permission and no membership | — | — | Greeting + available quick actions only |

A requested scope the account can't open falls back to its first allowed
scope (never an error that reveals the department exists). Every service
called re-checks its own permission.

Money in the response, by permission:

| Block | Needs |
|---|---|
| Invoiced sales (company) | `orders:view-prices` + (`finance:view-summary` or profit permission) |
| Recognised revenue, direct costs, gross / net, margin, fixed, operating, department lines, trends, «غير موزع» | `finance:reports` or `finance:department-profit` |
| Cash & bank, cash in/out, negative accounts, cash trend | `treasury:view` or `treasury:manage` |
| Customer receivables, records needing a decision | `finance:reports` |
| Overdue receivables (> 10 days after full delivery) | `orders:view-prices` + `payments:view` |
| Supplier payables / supplier credit | `suppliers:view-balances` |
| Customer credit | `customers:view-balances` or `finance:reports` |
| Unposted inventory costs | `costs:close` or `finance:reports` |
| Unallocated general expenses | `allocations:configure` or `finance:reports` |
| Inventory valuation | owner or `inventory:view-costs` |
| Department member money | membership `canViewMoney` (+ `canViewCollections` for allocated collections), never with a work-type restriction |

## 3. KPI definitions

Each order is counted **once** even with several departments. Invoice items
(«بنود») are counted separately and labelled as items.

| KPI | Definition (`order-filters.ts`) | Basis | Drill-down |
|---|---|---|---|
| إجمالي الأوردرات | not archived | current | `/orders` |
| أوردرات جديدة | `received_date` in period | period | `/orders?status=received&from&to` |
| شغّالة | status NEW or IN_PROGRESS | current | `?status=open` |
| لسه مبدأتش / تحت التنفيذ | status NEW / IN_PROGRESS | current | `?status=NEW` / `IN_PROGRESS` |
| مستنية خامات | open, with an OPEN requirement where required > reserved + net consumed (same arithmetic as `requirementNumbers`) | current | `?status=materials` |
| متأخرة | open and `delivery_date` < today (Cairo) | current | `?status=overdue` |
| جاهزة للتسليم | open, Σ valid ready > Σ valid delivered | current | `?status=ready` |
| اتسلّم جزء منها | open, at least one valid delivery | current | `?status=partial` |
| اتسلّمت بالكامل | COMPLETED and `delivered_on` (date of the completing delivery) in period | period | `?status=delivered&from&to` |
| تكاليفها مش مقفولة | not cancelled, cost status PENDING / IN_PROGRESS / NEEDS_REVIEW | current | `?status=costs` |
| تكاليف محتاجة مراجعة | not cancelled, NEEDS_REVIEW | current | `?status=cost-review` |

Department scope adds `department=<id>`; a work-type filter adds `work=<service>`
(the same item must match both). Member scopes link to
`/departments/<id>/orders?filter=…` with the same definitions.
**Reconciliation is tested for every KPI of four views** (overall, department,
department + work type, technician member).

Production figures (period, one unit at a time — pieces, metres, copies of
paper files, measured lots never added together):

| Figure | Source & date |
|---|---|
| قطع خلصت | `production_ready.ready_date` |
| عمليات إنتاج | `production_stage_progress.work_date` (each operation separately — not finished garments) |
| اتسلّم للعميل | `deliveries.delivered_at` |
| تسليم أماكن داخلي | `placement_handovers.handed_at` (internal — never a customer delivery) |
| قطع للتزيين | `item_handovers.handed_at` (manufacturing → decoration) |

Money figures — see `financial-accounting.md` for the policies:

| Figure | Source | Basis |
|---|---|---|
| مبيعات مفوترة | Σ order totals received in the period (department scope: the department's item values) | period |
| إيراد معترف به | `getDepartmentProfitability` — orders whose last valid delivery completed them in the period | period |
| تكاليف مباشرة | same report — booked costs + inventory postings + labour | period |
| مجمل الربح / الهامش | revenue − direct costs; margin to 2 decimals | period |
| تكاليف ثابتة / مصاريف تشغيل | expenses dated in the period (capital purchases excluded and noted) | period |
| صافي النتيجة الإدارية | gross − operating − fixed (company); department: gross − own − fixed − allocated | period |
| الفلوس المتاحة | treasury accounts' balances today; «غير مكتمل» when payments lack an account | current |
| فلوس دخلت / خرجت | `treasuryPeriodFlows` (payment / movement dates) | period |
| لينا عند العملاء | `getReceivables` total (not cash) | current |
| متأخر تحصيله | `listOverdueReceivables` (> 10 days after full delivery) | current |
| علينا للموردين | `supplierTotals` Σ balance (purchases received + booked services − payments) | current |

**Provisional result**: the number of orders recognised in the period whose
costs are not CLOSED is shown above the money tiles.
**Negative treasury balance**: each negative account is a red line linking
to `/treasury/ledger?accountId=…`; it stays inside the total (never hidden).

### Dashboard vs monthly closing

The dashboard's profit figures are the **department profitability report**
(`/accounts/departments`); its totals reconcile line by line with the
departments + «غير موزع» (`reconciles`). The monthly closing page
(`/accounts/monthly`) uses the same recognition policy but its net result
also deducts costs of cancelled orders and wages not attributed to any order
in the month; those two lines are shown there, not on the dashboard. The
dashboard says which report its numbers come from.

## 4. Date filters

`src/lib/dashboard/range.ts` — Cairo calendar dates, inclusive:
today; **week = Saturday → Friday** (Egyptian working week); this month
(default); previous month; custom (from ≤ to, at most ~3 years; invalid input
falls back to this month). The chosen scope / period / work type is kept in a
per-device cookie (`benuu_dash`, 90 days) and re-validated on the server.

## 5. Department views

Every department scope shows only that department's items:
- work-type breakdown (DTF, Vinyl, Sublimation, Silkscreen, paper DTF/Vinyl
  with billed linear metres, ready products, raw materials) with ordered /
  ready / delivered / remaining, each in its own unit;
- current workflow stage of every open item (first stage not completed);
- placement progress (required / produced / handed over);
- sizes still to produce;
- manufacturing → decoration garment handovers;
- material requirements (required, reserved, consumed, available now, to buy);
- money only as allowed (see §2) — never the consolidated invoice value.

## 6. Reports & exports

`/reports` lists the on-screen reports and the CSV downloads the account may
use. Financial CSVs (Phase 3, `GET /api/exports/{kind}`, need
`finance:export` + the report permission) are unchanged. New operational CSVs
(`GET /api/exports/operations/{kind}`, the report's own permission, rows
limited to the viewer's order visibility, money columns only with the money
permission of the screen):

| Kind | Permission | Rows / filter |
|---|---|---|
| `orders` | `orders:view` (+ prices columns with `orders:view-prices`) | same filter as `/orders` (status, department, work, from/to, q) |
| `department-workload` | `orders:view` | dashboard department rows for the period, one line per unit |
| `production` | `production:view` | ready records by ready date |
| `deliveries` | `deliveries:view` | customer deliveries by delivery date |
| `placement-handovers` | `production:view` | internal placement handovers |
| `inventory-movements` | `inventory:view` (+ costs with `inventory:view-costs`) | movements by movement date |
| `material-consumption` | `costs:view` | `getMaterialConsumption` |
| `procurement` | `inventory:view` (+ obligation with costs) | latest 200 purchases (existing service limit) |

All CSV goes through `src/lib/csv.ts`: UTF-8 BOM (Arabic in Excel), CRLF,
quoting, and **formula injection neutralised** for cells starting with
`= + - @`, tab or CR unless the cell is a plain number (the previous guard let
`-1+cmd|…` through; fixed). Responses are `private, no-store`, `nosniff`.

## 7. Performance

Measured 2026-12-06 on an isolated local database (`benuuprint_perf`, Docker
PostgreSQL 17, Apple-silicon laptop) seeded **through the services**: 3,000
orders, 9,000 items, 1,500 payments, 6,000 ready records, 3,000 deliveries,
602 stock movements, 600 inventory cost postings, 300 customers. Median of 3
warm runs:

| Read | Median |
|---|---|
| Dashboard, all departments, this month | 398 ms |
| Dashboard, one department | 254 ms |
| Dashboard, custom 150 days | 432 ms |
| Orders list (page 1 / «ready» filter) | 7 ms / 14 ms |
| Customer statement / supplier statement | 5 ms / 4 ms |
| DTF tracking | 3 ms |
| Department profitability (month) | 91 ms |
| Monthly closing (month) | 16 ms |
| CSV orders (3,000 rows) / production (150 days) | 77 ms / 75 ms |

Most dashboard time is the seven profitability passes (period + six trend
months). `orders.received_date` and `orders.delivered_on` have no index; at
this size sequential scans are cheap — add indexes (additive migration) if the
order count grows by an order of magnitude. The dashboard runs its KPI counts and
aggregations in parallel; item-level work is one SQL pass bounded by open
orders. The six-month trends reuse `getDepartmentProfitability` with
`{ balances: false }` (skips current receivables/payables, which a trend does
not need). No cache was introduced, so there is no stale-figure risk.
