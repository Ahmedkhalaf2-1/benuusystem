-- Phase 2: costs added to a closed invoice item after closing are posted rows
-- with their own source type (the original inventory source stays allowed).
ALTER TABLE "order_costs" DROP CONSTRAINT IF EXISTS "order_costs_source_known";
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_source_known" CHECK ("source_type" IS NULL OR "source_type" IN ('INVENTORY_MOVEMENT', 'ITEM_ADJUSTMENT'));
