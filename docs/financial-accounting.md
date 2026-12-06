# Phase 3 — Financial & accounting system

Status: implemented on `feature/ui-ux-overhaul` (checkpoint after Phase 2 `57b2b58`).
Builds on [financial-model.md](financial-model.md), [treasury.md](treasury.md),
[monthly-closing.md](monthly-closing.md) and
[inventory-production-delivery.md](inventory-production-delivery.md).

**These are management figures, not statutory, tax or IFRS statements.** Items
marked ⚠ need owner / accountant approval before production use (§17).

## 1. Architecture — extend the existing ledgers, no parallel system

The existing sub-ledgers stay the source of truth; Phase 3 connects them.

| Economic event | Source of truth (table) | Stable source identity |
|---|---|---|
| Customer invoice / revision | `orders.total_price` + `order_revisions` | order id + revision version |
| Customer payment (cash in) | `order_payments` | idempotency key; `receipt_id` groups a multi-invoice receipt |
| Customer receipt (one amount → several invoices) | `customer_receipts` (header, no money by itself) | idempotency key |
| Customer advance / credit / refund | `customer_credit_entries` (ADVANCE, FROM_ORDER, APPLY, REFUND) | idempotency key; `order_payment_id` for APPLY |
| Payment reversal (entered in error) | void on the payment / receipt (kept, with reason) | row id |
| Inventory purchase receipt (supplier obligation) | `stock_movements` PURCHASE_RECEIPT grouped by `procurements` | receipt movement id(s) |
| Supplier return / receipt reversal | `stock_movements` RETURN / REVERSAL on the purchase | movement id |
| Supplier service / direct order cost | `order_costs` (booked, with supplier) | cost id |
| Inventory consumption / POS cost of sale | `order_costs` with `source_type = INVENTORY_MOVEMENT`, `source_id = movement id` | **unique (source_type, source_id)** |
| Supplier payment (one amount → several obligations) | `supplier_payments` header + `outgoing_payments` rows | idempotency key |
| Supplier credit applied / refunded | `supplier_credit_entries` (APPLY, REFUND) | idempotency key |
| General / department / fixed expense | `general_expenses` (+ `department_id`, `category_option_id`, `is_fixed`, `is_capital`) | idempotency key |
| Expense allocation | `expense_allocations` (snapshot) | expense id + active rows |
| Shared order-cost allocation | `order_cost_allocations` (snapshot) | cost id + active rows |
| Treasury transfer / capital / drawing / adjustment | `treasury_movements` | idempotency key |
| Budget (plan, not money) | `budget_lines` | (month, category, department, description) |
| Period close | `monthly_closes` (+ `monthly_close_events`) | month |

Every financial row carries amount, effective business date, recorded
timestamp, responsible user, void/reversal fields and an idempotency key.
Order / item / department / customer / supplier references are set where they
apply (general expenses have no order — none is invented).

**No journal entries.** The existing design is sub-ledgers derived at read
time; adding a double-entry journal would duplicate them. Reconciliation is
done between sub-ledgers instead (§12).

## 2. Inventory → finance (the Phase 2 contracts, completed)

- **Purchase request** (`procurements` with nothing received) owes nothing.
- **Receipt** → supplier obligation = net received × purchase price
  (receipts − returns to the supplier − receipt reversals), computed per
  purchase; partial receipts owe their part. Never depends on closing an
  order's costs. Duplicate / concurrent receipts are one movement (idempotency).
- **Consumption / POS sale** → one `order_costs` row per movement, posted in
  the same transaction as the movement (`postMovement`), at the cost stored on
  the movement (moving average of that day). Later purchases never change it.
  No supplier on these rows → never a second payable.
- **Reversal** of an issue → posts exactly the negative of the original posting
  (not today's average); a reversal can happen once (`reversal_of_id` unique).
  **Customer return** into stock → negative posting at the return's cost.
  Negative amounts are allowed ONLY on inventory-sourced rows (DB CHECK).
- **Return to the supplier after payment** → the purchase is paid above its
  value: an explicit **supplier credit**, usable to settle another obligation
  (APPLY, no cash) or refunded by the supplier (REFUND, cash in). The original
  payment is never edited or deleted.
- **Backfill / reconciliation**: the migration posts every costed Phase 2
  movement once (`ON CONFLICT DO NOTHING`); the service
  `backfillInventoryCosts` (button on «القفل النهائي») does the same and is
  idempotent. Movements with an **unknown cost are not posted** — they are
  listed for review. Orders whose costs were already CLOSED without these
  rows become NEEDS_REVIEW.
- **Legacy paper cost vs inventory cost**: Phase 1 paper draft rows stay drafts
  (never actual costs). A manual material cost on an item that already has
  inventory material (or the same material name) is a **duplicate suspect**:
  entering one needs an explicit "separate purchase" confirmation, and an
  unconfirmed suspect blocks closing the order's costs.

## 3. Cost tracking & closing

- Each invoice item is shown separately; inventory-derived rows are marked
  «من المخزن — تلقائي» and are not editable (they are corrected by reversing
  the stock movement). Manual entries: name, quantity, unit, unit cost,
  computed total, supplier, payment terms (paid / partial / on account),
  method, date, proof attachment, notes, department or item, or "whole order".
- **Shared order costs** (no item, no department) on a multi-department order
  need an explicit split (by item value / equally / manual), stored as an exact
  snapshot; replacing it keeps the old one.
- **Closing review** (blocks the close): unposted inventory costs, unconfirmed
  duplicate suspects, unallocated shared costs, purchases still waiting for
  goods. Warnings: requirements not fully consumed, drafts (drafts are posted
  on close, as before). Zero costs need the explicit "costs are really zero".
- Close / reopen now use the `costs:close` permission (owner by default).
  Closed: no new entries, no consumption, POS delivery/void, item returns or
  reversals (Phase 2 `assertCostsOpen`), and inventory rows can't be voided or
  amended. Reopening keeps posted rows; corrections are audited revisions.

## 4. Customers

- **Statement** (`/customers/[id]/account`): every invoice with original and
  current total and revisions, collected, outstanding, excess; payments,
  receipts, credits, refunds; customer designs; date range; CSV and PDF.
- **Collected per order** = valid payments (cash or settled from credit) −
  excess refunded / moved to credit. Used everywhere (`sumValidPayments`,
  `paidByOrderIds`, receivables, overdue, documents, profitability).
- **Collection**: one receipt allocated explicitly to one or several open
  invoices (each ≤ its outstanding, orders locked in a fixed order → no
  concurrent over-allocation). An unallocated remainder is refused unless
  "keep as customer credit" is chosen (needs `payments:refund`).
- Four distinct corrections: **void** (entered in error), **refund** (money
  out), **invoice reduction** (revision), **credit** (kept for later).
- **Invoice reduction below collected** (57,000 with 20,000 collected → 15,000):
  the ordinary edit is refused; the authorized edit must carry an
  `excessResolution` (REFUND from an account, or CREDIT) and both happen in one
  transaction, audited as `INVOICE_REDUCED`. Same for cancelling a paid order.

## 5. Suppliers

- **Statement** (`/suppliers/[id]/account`): purchases (net received) and
  booked services in ONE payable; payments with allocations; credits/refunds.
- **Pay supplier**: one payment, allocations to one or several obligations;
  allocations must equal the amount (no silent advance ⚠ see §17), each ≤
  remaining; serialized per supplier; duplicates replay. Treasury goes down
  once; no cost is created. Reversal voids the header and its allocations
  together (refused if its excess was already used as credit).
- Drafts are never payable; purchase requests are never payable.

## 6. Treasury

Unchanged balance rule, extended with: customer advances (in), customer
refunds (out), supplier refunds (in). Settlements from credit
(`CUSTOMER_CREDIT` / `SUPPLIER_CREDIT` methods) never touch the treasury.
Transfers are internal (`treasury:transfer`). Receivables, payables,
inventory value and profit are never shown as cash. Methods: Cash, InstaPay,
Vodafone Cash (new), Bank transfer, Other; "credit / on account" is a payment
term (unpaid), not a method. Negative balances are shown, not blocked
(existing behavior).

## 7. Expenses, fixed costs, budget, allocation

- Expense: configurable category (`expense_categories`, inline creation with
  `budgets:manage`), owning department or general, fixed, **capital**
  (equipment: recorded and paid, excluded from operating results ⚠ no
  depreciation invented), receipt attachment, pay now / partly / on account.
- Inventory purchases are never expenses; order material costs are never
  department expenses.
- **Budget** (`/accounts/budget`): planned vs incurred vs paid per category
  (and department). A budget is never an expense; an incurred unpaid cost is
  never cash out; paying it is never a second expense. Recurring templates
  (existing) generate the month's actual rows only on request.
- **Allocation** of general expenses (`/accounts/departments`): EQUAL (active
  departments), PERCENT (must total 100.00%), REVENUE or DIRECT_COST (of the
  expense's month), MANUAL (must equal the expense). Exact piasters,
  largest remainder, ties by department order. Stored snapshot with its basis;
  re-allocating keeps the old snapshot; refused in a closed month. The policy
  is configurable (`finance_settings`); default proposal REVENUE ⚠, applied
  only when someone allocates.

## 8. Profitability

- **Order**: gross profit = revenue − actual direct costs (booked manual costs
  + inventory postings + allocated labour); margin with 2 decimals
  (`marginPrecise`, e.g. 15.16) next to the existing 1-decimal one. Drafts and
  supplier payments never reduce profit; collections never add revenue.
  Provisional until costs closed, no drafts, fully delivered (existing rule).
  GHE: 57,000 − 48,360 = 8,640 (15.16 %).
- **Department** (`/accounts/departments`): revenue by item department
  (existing value attribution incl. owner splits), direct costs by item /
  department / shared split, department expenses, fixed costs, allocated
  general expenses, net. Amounts without a legitimate attribution are shown as
  «غير موزع» (unallocated revenue of single-total orders, multi-department
  labour ⚠, unallocated general expenses). Σ departments + unallocated =
  company, checked on every read (`reconciles`). Legacy «كوفرات» keeps its own
  line. Receivables per department only for single-department orders;
  payables only for costs tagged to a department.
- Partner settlements: formulas unchanged (they read booked costs with the
  partner's supplier; inventory rows have no supplier, so nothing changes).

## 9. Recognition policy & monthly closing

- **Default management policy: delivery-based** (existing). An order's revenue
  and ALL its direct costs belong to the month of its last valid physical
  delivery; partial deliveries are not revenue (no reliable partial
  attribution — disclosed limitation); open work is WIP. Expenses by expense
  date, cash by payment date, Cairo calendar dates (never timestamps).
- **Review/confirm** (existing, no lock) stays. **Final close** (new,
  `/accounts/close`, `periods:close`): blockers — unposted inventory costs,
  treasury not reconciled (unknown balance, discrepancy, unattributed
  payments, open counts), unresolved customer money, unallocated general
  expenses, supplier inconsistencies. Provisional orders need an explicit
  "accept provisional result" with a reason. Stores snapshot + policy.
- **After close** (status CLOSED): nothing dated in the month can be
  created, voided or amended (payments, receipts, credits, costs, expenses,
  outgoing payments, deliveries, stock movements, treasury movements), and no
  order recognised in the month can change revenue or costs — enforced in the
  services with a shared/exclusive advisory lock per month. **Late entries**
  are refused with the reason; they are recorded in an open month only when
  that is their true date, or after an audited reopen. Reopen needs a reason;
  every close/reopen is an event + audit row.

## 10. Overdue payments

Listed when fully delivered (COMPLETED, last valid delivery = full delivery
date) **more than 10 calendar days** ago with an outstanding balance: day 10
is not overdue, day 11 is (changed from "10 days or more"; the existing test
was updated to the requirement). Partial deliveries, production and placement
handovers never start it; fully paid clears it.

## 11. DTF tracking

Adds supplier paid / remaining per purchase (net of credits) and uses the
posted (net of reversals) material cost. Paper sales revenue stays separate
from internal consumption; order payments stay labelled "whole order".
Columns and CSV follow the viewer's permissions.

## 12. Reconciliation checks

- Stock: `reconcileBalances()` (balances = Σ movements).
- Inventory → costs: `listUnpostedInventorySources()` (nothing unposted).
- Treasury: monthly panel calculated closing = ledger closing; new flows are
  counted in both.
- Departments vs company: `reconciles` flags.
- Supplier accounts: no obligation with negative net paid.

## 13. Permissions (new, all server-side)

`customers:view-balances`, `payments:refund`, `treasury:view`,
`treasury:transfer`, `costs:close`, `budgets:manage`, `allocations:configure`,
`finance:department-profit`, `periods:close`, `finance:export`. Existing:
`payments:record`, `payments:void`, `payables:pay`, `suppliers:view-balances`,
`inventory:view-costs`, `costs:record`, `expenses:record`, `finance:reports`.
All grantable to staff with dependencies; partners get none. CSV exports need
`finance:export` AND the report's permission (checked by the same service).
Attachments are served only through the money record they belong to; a record
can only link an attachment its author uploaded. Phase 4: `periods:close` alone (with its
dependencies) opens the monthly closing and the final close; it no longer needs
the owner-only `treasury:manage`, `finance:reports` or `labor:view`.

## 14. Attachments & audit

Payment proofs, supplier documents and expense receipts reuse the private
content-addressed storage (`UPLOAD_DIR`); `financial_attachments` rows; the
restore drill verifies them like design files. New audit actions: inventory
cost posted, receipts, credits, invoice reduced, supplier payments/credits,
allocations, duplicate confirmations, categories, budget lines, settings,
period close/reopen, attachment upload — each with user, time, business date,
references and before/after where applicable.

## 15. Reports & exports

Statements (customer, supplier), treasury ledger, expenses, order
profitability (month), department profitability, budget, overdue — CSV via
`/api/exports/{kind}`; existing PDFs (invoice, customer statement) include
refunds / credit moves as negative lines.

## 16. Migration `20261226090000_financial_accounting`

Additive: new enum values, columns, tables, CHECK constraints (manual costs
stay positive; one target per payment out; credit-entry shapes), seeded
expense categories (existing expenses linked to the matching one), inventory
cost backfill (idempotent), closed orders with newly posted costs →
NEEDS_REVIEW. Nothing existing is changed or deleted (tested).

## 17. Decisions made without explicit guidance ⚠ (owner / accountant approval)

1. Inventory costs are posted into `order_costs` (one row per movement)
   instead of a new journal; reversals post negative rows.
2. Supplier payments must be fully allocated — **no unallocated supplier
   advances**; prepayments are recorded when the obligation exists.
3. Customer overpayment becomes credit only by explicit choice.
4. Credit note = audited invoice revision + explicit excess resolution (no
   separate credit-note document numbering).
5. Equipment purchases are excluded from operating results; **depreciation
   policy not defined**.
6. Proposed default allocation method: by department revenue of the month.
7. Labour of multi-department orders: **Phase 4** — labour a worker logged on
   a specific item goes to that item's department; labour logged on the order
   without an item stays unallocated (visible). Labour is always included in
   department / closing figures, whoever views them.
8. Delivery-based recognition, full delivery only (no partial recognition).
9. Final close blocks late entries (no automatic "post to next month").
10. Overdue threshold changed to "more than 10 days".
11. Negative treasury balances remain allowed (shown, not blocked).
12. ~~The legacy single-total edit form does not offer the excess
    resolution~~ — **Phase 4**: it does (same service path, `payments:refund`).

## 18. Remaining limitations

- No statutory statements, VAT/tax, or depreciation.
- No partial-delivery revenue recognition.
- Department receivables only for single-department orders; customer
  collections are not attributed to departments without an allocation.
- Final close: the owner, or an account granted `periods:close` (Phase 4;
  previously owner-only through `treasury:manage` / `finance:reports` / `labor:view`).
- Supplier advances (before any obligation) are not supported.
