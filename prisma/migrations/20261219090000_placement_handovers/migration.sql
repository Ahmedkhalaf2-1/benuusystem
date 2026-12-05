-- Phase 2 completion: placement-level handovers («تسليم مكان»).
-- ADDITIVE ONLY: one new, empty table. No existing row changes; no placement
-- or handover is invented for older items or older delivery records.


CREATE TABLE "placement_handovers" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "placement_id" UUID NOT NULL,
    "order_group_size_id" UUID,
    "quantity" INTEGER NOT NULL,
    "handed_at" DATE NOT NULL,
    "notes" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "placement_handovers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "placement_handovers_idempotency_key_key" ON "placement_handovers"("idempotency_key");

CREATE INDEX "placement_handovers_order_id_idx" ON "placement_handovers"("order_id");

CREATE INDEX "placement_handovers_order_group_id_placement_id_idx" ON "placement_handovers"("order_group_id", "placement_id");

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_placement_id_fkey" FOREIGN KEY ("placement_id") REFERENCES "order_item_placements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_order_group_size_id_fkey" FOREIGN KEY ("order_group_size_id") REFERENCES "order_group_sizes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "placement_handovers" ADD CONSTRAINT "placement_handovers_quantity_check" CHECK ("quantity" > 0);
