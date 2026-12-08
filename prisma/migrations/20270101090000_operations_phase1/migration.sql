-- AlterTable
ALTER TABLE "procurements" ADD COLUMN     "department_id" UUID;

-- AlterTable
ALTER TABLE "product_presets" ADD COLUMN     "department_id" UUID,
ADD COLUMN     "variant" VARCHAR(60),
ADD COLUMN     "warehouse_id" UUID;

-- CreateTable
CREATE TABLE "warehouses" (
    "id" UUID NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "department_id" UUID,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "equipment_units" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "code" VARCHAR(60) NOT NULL,
    "department_id" UUID,
    "condition" VARCHAR(20) NOT NULL DEFAULT 'READY',
    "notes" VARCHAR(500),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "equipment_units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_counts" (
    "id" UUID NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "warehouse_id" UUID,
    "scope_key" VARCHAR(60) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "notes" VARCHAR(500),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "inventory_counts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_count_lines" (
    "id" UUID NOT NULL,
    "count_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "size_label" VARCHAR(24) NOT NULL DEFAULT '',
    "recorded_qty" DECIMAL(14,3),
    "counted_qty" DECIMAL(14,3),
    "checked_at" TIMESTAMPTZ(3),
    "checked_by_id" UUID,
    "reason" VARCHAR(200),
    "notes" VARCHAR(500),
    "adjustment_id" UUID,
    "adjusted_at" TIMESTAMPTZ(3),

    CONSTRAINT "inventory_count_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouses_key_key" ON "warehouses"("key");

-- CreateIndex
CREATE UNIQUE INDEX "warehouses_name_key" ON "warehouses"("name");

-- CreateIndex
CREATE UNIQUE INDEX "equipment_units_code_key" ON "equipment_units"("code");

-- CreateIndex
CREATE INDEX "equipment_units_department_id_condition_idx" ON "equipment_units"("department_id", "condition");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_counts_month_scope_key_key" ON "inventory_counts"("month", "scope_key");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_count_lines_adjustment_id_key" ON "inventory_count_lines"("adjustment_id");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_count_lines_count_id_product_id_size_label_key" ON "inventory_count_lines"("count_id", "product_id", "size_label");

-- CreateIndex
CREATE INDEX "procurements_department_id_created_at_idx" ON "procurements"("department_id", "created_at");

-- CreateIndex
CREATE INDEX "product_presets_warehouse_id_idx" ON "product_presets"("warehouse_id");

-- CreateIndex
CREATE INDEX "product_presets_department_id_idx" ON "product_presets"("department_id");

-- AddForeignKey
ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurements" ADD CONSTRAINT "procurements_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment_units" ADD CONSTRAINT "equipment_units_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment_units" ADD CONSTRAINT "equipment_units_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_counts" ADD CONSTRAINT "inventory_counts_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_counts" ADD CONSTRAINT "inventory_counts_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_count_lines" ADD CONSTRAINT "inventory_count_lines_count_id_fkey" FOREIGN KEY ("count_id") REFERENCES "inventory_counts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_count_lines" ADD CONSTRAINT "inventory_count_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product_presets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_count_lines" ADD CONSTRAINT "inventory_count_lines_checked_by_id_fkey" FOREIGN KEY ("checked_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Equipment condition and count status are closed lists.
ALTER TABLE "equipment_units" ADD CONSTRAINT "equipment_units_condition_check" CHECK ("condition" IN ('READY', 'NEEDS_REPAIR', 'OUT_OF_SERVICE'));
ALTER TABLE "inventory_counts" ADD CONSTRAINT "inventory_counts_status_check" CHECK ("status" IN ('OPEN', 'CLOSED'));
ALTER TABLE "inventory_counts" ADD CONSTRAINT "inventory_counts_month_check" CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$');

-- The five warehouse views (idempotent; departments matched by kind when present).
INSERT INTO "warehouses" ("id", "key", "name", "department_id", "sort_order")
SELECT gen_random_uuid(), w.key, w.name, (SELECT d.id FROM "departments" d WHERE d.kind = w.kind), w.sort
FROM (VALUES
  ('EMBROIDERY', 'مخزن التطريز', 'EMBROIDERY', 1),
  ('DTF', 'مخزن DTF', 'PAPER_PRINTING', 2),
  ('PRINTING', 'مخزن الطباعة', 'PRINTING', 3),
  ('RAW', 'مخزن الخامات', NULL, 4),
  ('FINISHED', 'مخزن الملابس والمنتجات الجاهزة', NULL, 5)
) AS w(key, name, kind, sort)
WHERE NOT EXISTS (SELECT 1 FROM "warehouses" x WHERE x.key = w.key);

-- Existing products get a warehouse view from what they already are (no stock change).
UPDATE "product_presets" SET "warehouse_id" = (SELECT id FROM "warehouses" WHERE key = 'DTF')
WHERE "warehouse_id" IS NULL AND "material_kind" = 'DTF_PAPER';
UPDATE "product_presets" SET "warehouse_id" = (SELECT id FROM "warehouses" WHERE key = 'RAW')
WHERE "warehouse_id" IS NULL AND "classification" = 'RAW_MATERIAL';
UPDATE "product_presets" SET "warehouse_id" = (SELECT id FROM "warehouses" WHERE key = 'FINISHED')
WHERE "warehouse_id" IS NULL AND "classification" IN ('FINISHED_PRODUCT', 'PRODUCT_FOR_SALE');

