# Phase 2 — Inventory, production workflows & delivery

Status: implemented on `feature/ui-ux-overhaul` (checkpoint commit with Phase 1).
Builds on [multi-department-orders.md](multi-department-orders.md) (Phase 1).
Phase 3 (accounting, supplier payments, profitability) is **not** started; its
contracts are in §11.

## 1. Migrations (additive only)

| Migration | Adds |
|---|---|
| `20261212090000_inventory_production_delivery` | Inventory columns on `product_presets` (classification, unit, availability, sizes, min stock, default supplier, material kind); `stock_balances`, `stock_movements`, `material_requirements`, `procurements`; `workflow_templates` / `workflow_template_stages` (seeded per service), `item_workflow_stages`, `item_workflow_events`; `item_dependencies`, `item_handovers`, `item_shortages`; `production_stage_progress.placement_id`; `orders.delivered_on` (backfilled from existing deliveries). |
| `20261219090000_placement_handovers` | `placement_handovers` (internal handover of a placement's work; `CHECK (quantity > 0)`, unique idempotency key). |

Nothing existing is rewritten: old production/delivery rows keep their values
(test: *applies on pre-Phase-2 data without changing or inventing anything*).
Items that existed before the migration get no workflow stages, so they are not
retroactively gated.

## 2. Inventory

- **One catalog**: inventory products are the existing `product_presets`
  (POS presets included), classified as خامة / منتج تام / منتج للبيع / حسب الطلب,
  with a unit (`SALE_UNITS`), optional sizes, min stock and default supplier.
- **Units**: decimal units (meter, kg, liter, linear meter) take ≤ 3 decimals;
  counted units whole numbers only. Arabic digits and `٫` are accepted.
  Quantities are stored as exact decimals and computed as thousandths (bigint).
- **Ledger**: every change is a signed `stock_movements` row — `OPENING`,
  `PURCHASE_RECEIPT`, `CONSUMPTION`, `POS_SALE`, `PRODUCTION_RECEIPT`, `RETURN`,
  `ADJUSTMENT`, `REVERSAL`. Movements are never edited or deleted; a mistake is
  corrected by a `REVERSAL` (`reversal_of_id` unique → reversed once) or an
  adjustment. Each movement has a unique `idempotency_key` and, when it comes
  from another record, a unique `source_ref` (e.g. `delivery:<id>`).
- **Balances**: `stock_balances` per product (+ size), updated in the same
  transaction under `SELECT … FOR UPDATE`; `CHECK (on_hand >= 0)` makes negative
  stock impossible even if code is wrong. `reconcileBalances()` proves balances
  = sum of movements (run in tests).
- **Cost**: moving weighted average (`avg_cost`, 4 decimals). Each consumption
  stores its own `unit_cost` and `total_cost` at the moment it happens; later
  receipts change the average for the future only — history is never rewritten.
- **Reservations**: stock reserved for an order lives on `material_requirements`
  (reserved / on order / received / consumed); cancelling an order releases
  reservations but never restores consumption already done.
- **Permissions**: `inventory:view`, `inventory:view-costs`, `inventory:manage`,
  `inventory:receive`, `inventory:adjust`, `inventory:consume`,
  `procurement:manage`. All enforced in services.
- **Screens**: `/inventory` (balances), `/inventory/new`, `/inventory/[id]`,
  `/inventory/movements`, `/inventory/requirements`, `/inventory/purchases`.

## 3. Made-to-order procurement

A requirement that stock can't cover becomes a purchase request
(`procurements`, status requested → partially received → received / cancelled).
Requests are only created for real shortfalls, can be cancelled before receipt,
and are listed per supplier. **A request is not an obligation**: the supplier
obligation is derived only from receipts (`received quantity × unit cost`),
minus returns and receipt reversals (see §11).

## 4. Paper printing & POS

- **DTF / vinyl paper items** pick their material from inventory
  (`paperMaterial.productId`). If stock is short, the order requires a supplier
  and price per meter and opens a purchase request for the shortfall. «جاهز»
  needs the real consumption to have been recorded; completing the order never
  consumes again (test 15). Example: vinyl 50 m opening, 30 consumed → 20; DTF
  0 → 100 required → 100 received → 100 consumed → 0.
- **POS items** (`READY_PRODUCT`, `RAW_MATERIAL`): stock is reserved at order
  time per size; the `POS_SALE` movement is posted exactly once on physical
  delivery (`source_ref = delivery:<id>`); voiding the delivery reverses it,
  once, even if two voids race. Stock-only products are refused when not
  available; made-to-order products are accepted but can't be delivered until
  received.

## 5. Production workflows

- Templates per service (`/settings/workflows`, `workflows:configure`) with
  ordered stages; stages can be `before production` (gates), `only with
  dependents` (e.g. «تسليم للطباعة / التطريز»), or inactive. Defaults in
  `src/lib/production/workflow-defaults.ts`, seeded by the migration.
- A new item **snapshots** its template into `item_workflow_stages`; editing the
  template changes new items only (test 31).
- Stage changes are optimistic (`version`), audited in `item_workflow_events`.
- Production and «جاهز» are refused until the item's gate stages are complete.

## 6. Linked items (manufacturing → decoration)

- An embroidery/print item can be linked to the manufacturing (GARMENT) item it
  is applied on (`item_dependencies`). Garments move between departments with
  `item_handovers`; decoration production is capped at garments received.
- **Stable references (fixed in the finalization)**: the form and API link items
  by `appliesTo` = the target's database id (existing items) or `clientKey`
  (new items in the same submission) — never by position. Removing a garment
  item in the form flags its dependents («بند التصنيع المربوط اتشال») and blocks
  saving until the user picks again; nothing is silently relinked. The server
  refuses unknown, self, removed and non-manufacturing targets, and refuses
  moving a link once handovers or production were recorded.
- Items without a manufacturing item (customer-supplied garments) work
  independently, with no handover.

## 7. Placement × size production

Production of a decorated item is recorded per placement (and size when the
item has sizes). Placements/sizes of another item are refused. A placement with
its own quantity (e.g. sleeve 50 of 100) is bounded by it.

## 8. Placement handover vs physical delivery

Two different things, stored separately:

| | Placement handover (`placement_handovers`) | Physical delivery (`deliveries`) |
|---|---|---|
| Meaning | Internal: «شغل مكان الكم اتسلم» | Garments leave to the customer |
| Bound | ≤ that placement's production (per size) | ≤ verified finished pieces («جاهز») |
| Affects order status / completion | No | Yes |
| Sets `delivered_on` / starts overdue-payment countdown | No | Yes (last physical delivery) |
| Counted in invoice "delivered" | No | Yes |

- Each placement shows required / produced / handed / remaining.
- Handover is idempotent (unique key, also when two identical requests race),
  locked per order, audited (`PLACEMENT_HANDOVER_RECORDED` / `_VOIDED`);
  voiding production below what was handed over is refused.
- **Garments are counted once**: a physical piece is «جاهز» only when every
  placement it needs is done (`confirmAllOperations`; full placements bound the
  ready count), and is delivered once on its item. A decoration item linked to
  a garment item has no deliveries of its own — its delivered count is derived
  as `min(ready, garment delivered)` — and the invoice delivery summary counts
  only physical items (100 hoodies + embroidery + DTF on them = 100 pieces).
- Handovers are optional: customer delivery is never blocked by a missing
  handover, only by unfinished pieces.

## 9. Status dimensions & delivery date

Order screens show separate dimensions (production / delivery / ready-not-
delivered). An order completes only when every item is delivered; the full
delivery date is the date of the real last physical delivery. Partial delivery,
delivery by size, rejection beyond ready and concurrent delivery are enforced
under the order lock.

## 10. DTF tracking

`/dtf` (`dtf:track`) lists DTF paper sales, DTF consumption on garments and POS
DTF material sales with quantities and the item amounts as invoiced — no new
revenue is invented and nothing is counted twice. CSV at
`/api/reports/dtf`. Technicians see quantities only.

## 11. Phase 3 contracts (not implemented)

> **Implemented in Phase 3** — see [financial-accounting.md](financial-accounting.md) §2.

Phase 3 accounting must consume these, not recompute them:

1. **Material cost** = one entry per `stock_movements` row of type
   `CONSUMPTION` / `POS_SALE` and their `REVERSAL` / `RETURN`, keyed by the
   movement id, using the movement's stored `total_cost` (never the current
   average). The cost workspace already lists these per order
   («خامات ومنتجات من المخزن») so they aren't entered again as manual costs.
2. **Supplier obligations** = one entry per `PURCHASE_RECEIPT` movement id
   (`procurement_id`, `supplier`, `quantity × unit_cost`), minus returns and
   reversals of that receipt. Purchase requests and estimates (`procurements`
   not yet received, paper price estimates) are **not** obligations.
3. Paper items no longer create the Phase 1 draft cost row: their material
   comes from inventory, the supplier and price per meter go on the purchase
   request, and the **receipt** is the obligation. Draft cost rows created by
   Phase 1 orders stay as they were; Phase 3 must not book both for one order.
4. Closed costs: `assertCostsOpen` refuses consumption, reversals, item returns
   and POS deliveries/voids on orders whose costs are CLOSED; reopening costs
   is the only way, and it is audited.
5. Not done (Phase 3): supplier payments against receipts, profitability per
   order/department using movement costs, refunds/credit notes.

## 12. Decisions made without explicit guidance

- Inventory reuses `product_presets` instead of a parallel product table (one
  catalog for POS and stock).
- Moving weighted average, not FIFO; consumption freezes its own cost.
- Obligations come from receipts only; requests are commitments, not debts.
- Placement handover is internal only and never a customer delivery; physical
  delivery happens on the garment item for linked items.
- Pre-existing items get no workflow stages (no retroactive gates).
- On multi-department invoices the header shows the number of items instead of
  a summed quantity (100 hoodies + 200 decorations ≠ 300 pieces).
- Mixed-direction spec values in the PDF are wrapped in bidi isolates so e.g.
  «6 Pass 80%» stays in reading order.

## 13. Verification

See the matrix in the final Phase 2 report; tests:
`tests/integration/{inventory,production-delivery,placement-delivery-and-contracts,item-relationships,phase2-migration,backup-uploads}.test.ts`,
`tests/unit/inventory-rules.test.ts`.
