-- AlterTable
ALTER TABLE "inventory_count_lines" ADD COLUMN     "approved_by_id" UUID,
ADD COLUMN     "posting_date" DATE;

-- AlterTable
ALTER TABLE "inventory_counts" ADD COLUMN     "count_date" DATE;

-- AlterTable
ALTER TABLE "order_groups" ADD COLUMN     "cost_closed_at" TIMESTAMPTZ(3),
ADD COLUMN     "cost_closed_by_id" UUID,
ADD COLUMN     "cost_zero_confirmed" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "production_excess" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "placement_id" UUID,
    "size_label" VARCHAR(24),
    "quantity" INTEGER NOT NULL,
    "work_date" DATE NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "production_excess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "production_excess_idempotency_key_key" ON "production_excess"("idempotency_key");

-- CreateIndex
CREATE INDEX "production_excess_order_id_idx" ON "production_excess"("order_id");

-- AddForeignKey
ALTER TABLE "order_groups" ADD CONSTRAINT "order_groups_cost_closed_by_id_fkey" FOREIGN KEY ("cost_closed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_count_lines" ADD CONSTRAINT "inventory_count_lines_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_excess" ADD CONSTRAINT "production_excess_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_excess" ADD CONSTRAINT "production_excess_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "production_excess" ADD CONSTRAINT "production_excess_quantity_check" CHECK ("quantity" > 0);

-- Orders whose costs were already closed: every item counts as closed (same moment, same reviewer).
UPDATE "order_groups" g SET "cost_closed_at" = COALESCE(o."cost_reviewed_at", o."updated_at"), "cost_closed_by_id" = o."cost_reviewed_by_id"
FROM "orders" o
WHERE g."order_id" = o."id" AND o."cost_status" = 'CLOSED' AND g."cost_closed_at" IS NULL;

-- Counts recorded before Phase 2: count date = when the report was opened; posted adjustments = the day they were approved.
UPDATE "inventory_counts" SET "count_date" = ("created_at" AT TIME ZONE 'Africa/Cairo')::date WHERE "count_date" IS NULL;
UPDATE "inventory_count_lines" SET "posting_date" = ("adjusted_at" AT TIME ZONE 'Africa/Cairo')::date WHERE "adjustment_id" IS NOT NULL AND "posting_date" IS NULL;
