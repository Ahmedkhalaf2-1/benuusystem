-- Phase 2: inventory (stock ledger, requirements, procurement), production
-- workflows per item, placement-level production, manufacturing → decoration
-- dependencies and handovers, shortages, and the actual full-delivery date.
--
-- ADDITIVE ONLY. No existing row is deleted; no existing order, item, payment,
-- cost, production or delivery value changes. Backfills:
--   * product_presets: the new columns take their defaults (classification
--     PRODUCT_FOR_SALE, unit PIECE, availability MADE_TO_ORDER, no sizes).
--     NO stock balance or movement is created for any product: there is no
--     fictional opening stock. Owners record opening balances explicitly.
--   * orders.delivered_on: for COMPLETED orders only, the latest date of their
--     valid delivery records (a fact already in the database). Null otherwise.
-- Older items get NO workflow stages, requirements or placements: they are
-- legacy records and keep the pre-Phase-2 production rules.
-- Inserts: one default workflow template per service (src/lib/production/workflow-defaults.ts).


ALTER TABLE "orders" ADD COLUMN     "delivered_on" DATE;

ALTER TABLE "product_presets" ADD COLUMN     "availability" VARCHAR(20) NOT NULL DEFAULT 'MADE_TO_ORDER',
ADD COLUMN     "category" VARCHAR(60),
ADD COLUMN     "classification" VARCHAR(30) NOT NULL DEFAULT 'PRODUCT_FOR_SALE',
ADD COLUMN     "default_supplier_id" UUID,
ADD COLUMN     "material_kind" VARCHAR(30),
ADD COLUMN     "min_stock" DECIMAL(14,3),
ADD COLUMN     "notes" VARCHAR(500),
ADD COLUMN     "sizes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "unit" VARCHAR(20) NOT NULL DEFAULT 'PIECE';

ALTER TABLE "production_stage_progress" ADD COLUMN     "placement_id" UUID;

CREATE TABLE "stock_balances" (
    "product_id" UUID NOT NULL,
    "size_label" VARCHAR(24) NOT NULL DEFAULT '',
    "on_hand" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "reserved" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "avg_cost" DECIMAL(14,4),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "stock_balances_pkey" PRIMARY KEY ("product_id","size_label")
);

CREATE TABLE "stock_movements" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "size_label" VARCHAR(24) NOT NULL DEFAULT '',
    "type" VARCHAR(24) NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "unit" VARCHAR(20) NOT NULL,
    "movement_date" DATE NOT NULL,
    "unit_cost" DECIMAL(14,4),
    "total_cost" DECIMAL(14,2),
    "order_id" UUID,
    "order_group_id" UUID,
    "requirement_id" UUID,
    "procurement_id" UUID,
    "supplier_id" UUID,
    "delivery_id" UUID,
    "reversal_of_id" UUID,
    "source_ref" VARCHAR(160),
    "idempotency_key" UUID NOT NULL,
    "notes" VARCHAR(500),
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "material_requirements" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "size_label" VARCHAR(24) NOT NULL DEFAULT '',
    "purpose" VARCHAR(20) NOT NULL,
    "required" DECIMAL(14,3) NOT NULL,
    "reserved" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "material_requirements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "procurements" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "size_label" VARCHAR(24) NOT NULL DEFAULT '',
    "supplier_id" UUID,
    "requirement_id" UUID,
    "order_id" UUID,
    "order_group_id" UUID,
    "ordered_qty" DECIMAL(14,3) NOT NULL,
    "unit_cost" DECIMAL(14,4) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'ORDERED',
    "notes" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by_id" UUID,
    "cancel_reason" VARCHAR(300),

    CONSTRAINT "procurements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "workflow_templates" (
    "id" UUID NOT NULL,
    "service_type" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflow_templates_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "workflow_template_stages" (
    "id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "position" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "before_production" BOOLEAN NOT NULL DEFAULT false,
    "only_with_dependents" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflow_template_stages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "item_workflow_stages" (
    "id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "template_stage_id" UUID,
    "code" VARCHAR(40) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "position" INTEGER NOT NULL,
    "before_production" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "started_at" TIMESTAMPTZ(3),
    "started_by_id" UUID,
    "completed_at" TIMESTAMPTZ(3),
    "completed_by_id" UUID,
    "notes" VARCHAR(500),
    "attachment_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "item_workflow_stages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "item_workflow_events" (
    "id" UUID NOT NULL,
    "stage_id" UUID NOT NULL,
    "from_status" VARCHAR(20) NOT NULL,
    "to_status" VARCHAR(20) NOT NULL,
    "notes" VARCHAR(500),
    "by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "item_workflow_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "item_dependencies" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "source_group_id" UUID NOT NULL,
    "dependent_group_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "item_dependencies_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "item_handovers" (
    "id" UUID NOT NULL,
    "dependency_id" UUID NOT NULL,
    "source_size_id" UUID,
    "quantity" INTEGER NOT NULL,
    "handed_at" DATE NOT NULL,
    "notes" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "item_handovers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "item_shortages" (
    "id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "order_group_size_id" UUID,
    "placement_id" UUID,
    "quantity" INTEGER NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "item_shortages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stock_movements_reversal_of_id_key" ON "stock_movements"("reversal_of_id");

CREATE UNIQUE INDEX "stock_movements_source_ref_key" ON "stock_movements"("source_ref");

CREATE UNIQUE INDEX "stock_movements_idempotency_key_key" ON "stock_movements"("idempotency_key");

CREATE INDEX "stock_movements_product_id_size_label_movement_date_idx" ON "stock_movements"("product_id", "size_label", "movement_date");

CREATE INDEX "stock_movements_order_id_idx" ON "stock_movements"("order_id");

CREATE INDEX "stock_movements_order_group_id_idx" ON "stock_movements"("order_group_id");

CREATE INDEX "stock_movements_procurement_id_idx" ON "stock_movements"("procurement_id");

CREATE INDEX "stock_movements_requirement_id_idx" ON "stock_movements"("requirement_id");

CREATE INDEX "stock_movements_type_movement_date_idx" ON "stock_movements"("type", "movement_date");

CREATE INDEX "material_requirements_order_id_idx" ON "material_requirements"("order_id");

CREATE INDEX "material_requirements_product_id_status_idx" ON "material_requirements"("product_id", "status");

CREATE UNIQUE INDEX "material_requirements_order_group_id_product_id_size_label_key" ON "material_requirements"("order_group_id", "product_id", "size_label");

CREATE UNIQUE INDEX "procurements_idempotency_key_key" ON "procurements"("idempotency_key");

CREATE INDEX "procurements_product_id_status_idx" ON "procurements"("product_id", "status");

CREATE INDEX "procurements_supplier_id_idx" ON "procurements"("supplier_id");

CREATE INDEX "procurements_order_id_idx" ON "procurements"("order_id");

CREATE UNIQUE INDEX "workflow_templates_service_type_key" ON "workflow_templates"("service_type");

CREATE INDEX "workflow_template_stages_template_id_position_idx" ON "workflow_template_stages"("template_id", "position");

CREATE UNIQUE INDEX "workflow_template_stages_template_id_code_key" ON "workflow_template_stages"("template_id", "code");

CREATE UNIQUE INDEX "item_workflow_stages_order_group_id_position_key" ON "item_workflow_stages"("order_group_id", "position");

CREATE INDEX "item_workflow_events_stage_id_created_at_idx" ON "item_workflow_events"("stage_id", "created_at");

CREATE UNIQUE INDEX "item_dependencies_dependent_group_id_key" ON "item_dependencies"("dependent_group_id");

CREATE INDEX "item_dependencies_source_group_id_idx" ON "item_dependencies"("source_group_id");

CREATE UNIQUE INDEX "item_handovers_idempotency_key_key" ON "item_handovers"("idempotency_key");

CREATE INDEX "item_handovers_dependency_id_idx" ON "item_handovers"("dependency_id");

CREATE INDEX "item_shortages_order_group_id_idx" ON "item_shortages"("order_group_id");

CREATE INDEX "product_presets_classification_is_active_idx" ON "product_presets"("classification", "is_active");

CREATE INDEX "product_presets_material_kind_idx" ON "product_presets"("material_kind");

CREATE INDEX "production_stage_progress_placement_id_idx" ON "production_stage_progress"("placement_id");

ALTER TABLE "production_stage_progress" ADD CONSTRAINT "production_stage_progress_placement_id_fkey" FOREIGN KEY ("placement_id") REFERENCES "order_item_placements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_default_supplier_id_fkey" FOREIGN KEY ("default_supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_balances" ADD CONSTRAINT "stock_balances_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product_presets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product_presets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_requirement_id_fkey" FOREIGN KEY ("requirement_id") REFERENCES "material_requirements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_procurement_id_fkey" FOREIGN KEY ("procurement_id") REFERENCES "procurements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_reversal_of_id_fkey" FOREIGN KEY ("reversal_of_id") REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "material_requirements" ADD CONSTRAINT "material_requirements_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "material_requirements" ADD CONSTRAINT "material_requirements_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "material_requirements" ADD CONSTRAINT "material_requirements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product_presets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product_presets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_requirement_id_fkey" FOREIGN KEY ("requirement_id") REFERENCES "material_requirements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "procurements" ADD CONSTRAINT "procurements_cancelled_by_id_fkey" FOREIGN KEY ("cancelled_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "workflow_template_stages" ADD CONSTRAINT "workflow_template_stages_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "workflow_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_workflow_stages" ADD CONSTRAINT "item_workflow_stages_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "item_workflow_stages" ADD CONSTRAINT "item_workflow_stages_template_stage_id_fkey" FOREIGN KEY ("template_stage_id") REFERENCES "workflow_template_stages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_workflow_stages" ADD CONSTRAINT "item_workflow_stages_started_by_id_fkey" FOREIGN KEY ("started_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_workflow_stages" ADD CONSTRAINT "item_workflow_stages_completed_by_id_fkey" FOREIGN KEY ("completed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_workflow_events" ADD CONSTRAINT "item_workflow_events_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "item_workflow_stages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "item_workflow_events" ADD CONSTRAINT "item_workflow_events_by_id_fkey" FOREIGN KEY ("by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_dependencies" ADD CONSTRAINT "item_dependencies_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_dependencies" ADD CONSTRAINT "item_dependencies_source_group_id_fkey" FOREIGN KEY ("source_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_dependencies" ADD CONSTRAINT "item_dependencies_dependent_group_id_fkey" FOREIGN KEY ("dependent_group_id") REFERENCES "order_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "item_dependencies" ADD CONSTRAINT "item_dependencies_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_handovers" ADD CONSTRAINT "item_handovers_dependency_id_fkey" FOREIGN KEY ("dependency_id") REFERENCES "item_dependencies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_handovers" ADD CONSTRAINT "item_handovers_source_size_id_fkey" FOREIGN KEY ("source_size_id") REFERENCES "order_group_sizes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_handovers" ADD CONSTRAINT "item_handovers_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_handovers" ADD CONSTRAINT "item_handovers_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_order_group_size_id_fkey" FOREIGN KEY ("order_group_size_id") REFERENCES "order_group_sizes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_placement_id_fkey" FOREIGN KEY ("placement_id") REFERENCES "order_item_placements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Guards.
ALTER TABLE "stock_balances" ADD CONSTRAINT "stock_balances_non_negative" CHECK ("on_hand" >= 0 AND "reserved" >= 0);
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_quantity_check" CHECK ("quantity" <> 0);
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_type_check" CHECK ("type" IN ('OPENING', 'PURCHASE_RECEIPT', 'CONSUMPTION', 'POS_SALE', 'PRODUCTION_RECEIPT', 'RETURN', 'ADJUSTMENT', 'REVERSAL'));
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_cost_check" CHECK ("unit_cost" IS NULL OR "unit_cost" >= 0);
ALTER TABLE "material_requirements" ADD CONSTRAINT "material_requirements_qty_check" CHECK ("required" >= 0 AND "reserved" >= 0 AND "reserved" <= "required");
ALTER TABLE "material_requirements" ADD CONSTRAINT "material_requirements_purpose_check" CHECK ("purpose" IN ('PRODUCT', 'MATERIAL'));
ALTER TABLE "procurements" ADD CONSTRAINT "procurements_qty_check" CHECK ("ordered_qty" > 0 AND "unit_cost" >= 0);
ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_min_stock_check" CHECK ("min_stock" IS NULL OR "min_stock" >= 0);
ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_classification_check" CHECK ("classification" IN ('RAW_MATERIAL', 'FINISHED_PRODUCT', 'PRODUCT_FOR_SALE', 'MADE_TO_ORDER'));
ALTER TABLE "product_presets" ADD CONSTRAINT "product_presets_availability_check" CHECK ("availability" IN ('STOCK', 'MADE_TO_ORDER'));
ALTER TABLE "item_handovers" ADD CONSTRAINT "item_handovers_quantity_check" CHECK ("quantity" > 0);
ALTER TABLE "item_shortages" ADD CONSTRAINT "item_shortages_quantity_check" CHECK ("quantity" > 0);
ALTER TABLE "item_dependencies" ADD CONSTRAINT "item_dependencies_not_self" CHECK ("source_group_id" <> "dependent_group_id");
ALTER TABLE "item_workflow_stages" ADD CONSTRAINT "item_workflow_stages_status_check" CHECK ("status" IN ('PENDING', 'IN_PROGRESS', 'COMPLETED'));

-- Backfill: actual full-delivery date of already completed orders (from their own delivery records).
UPDATE "orders" o SET "delivered_on" = d.last
  FROM (SELECT "order_id", MAX("delivered_at") AS last FROM "deliveries" WHERE "voided_at" IS NULL GROUP BY "order_id") d
  WHERE o."id" = d."order_id" AND o."status" = 'COMPLETED' AND o."delivered_on" IS NULL;

-- Default workflow templates.
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'GARMENT', 'تصنيع للغير', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FABRIC_PURCHASING', 'شراء القماش', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PATTERN_SELECTION', 'اختيار الباترون', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'MEASUREMENTS', 'المقاسات والتجهيز', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'CUTTING', 'القص', 4, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'TRANSFER', 'تسليم للطباعة / التطريز', 5, true, false, true, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'SEWING', 'الخياطة', 6, false, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FINISHING', 'التشطيب', 7, false, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'QUALITY', 'مراجعة الجودة', 8, false, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FINAL_PREP', 'التجهيز النهائي', 9, false, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'GARMENT';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'EMBROIDERY', 'التطريز', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'THREAD_PREP', 'تجهيز الخيط', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'EMBROIDERY';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FILM_PREP', 'تجهيز الفيلم', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'EMBROIDERY';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'WORK_PREP', 'تجهيز الشغل', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'EMBROIDERY';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_STARTED', 'بدء الإنتاج', 4, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'EMBROIDERY';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_COMPLETED', 'انتهاء الإنتاج', 5, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'EMBROIDERY';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'DTF', 'طباعة DTF', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'DESIGN_PREP', 'تجهيز التصميم', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FILE_PREP', 'تجهيز الملف', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PAPER_PRINTING', 'طباعة الورق', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'CUTTING', 'القص', 4, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'HEAT_PRESS_PREP', 'تجهيز المكبس', 5, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRESSING', 'الكبس', 6, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_REGISTRATION', 'تسجيل الإنتاج', 7, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'SILKSCREEN', 'طباعة سلك سكرين', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FILM_PREP', 'تجهيز الفيلم', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'INK_TYPE', 'اختيار نوع الحبر', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'INK_COLOR', 'اختيار لون الحبر', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'SCREEN_PREP', 'تجهيز الشاشة', 4, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_STARTED', 'بدء الإنتاج', 5, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_COMPLETED', 'انتهاء الإنتاج', 6, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_REGISTRATION', 'تسجيل الإنتاج', 7, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SILKSCREEN';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'VINYL', 'طباعة فينيل', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'MATERIAL_PREP', 'تجهيز / شراء الخامة', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'VINYL_TYPE', 'اختيار نوع الفينيل', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'COLOR', 'اختيار اللون', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'DESIGN_PREP', 'تجهيز التصميم', 4, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'CUTTING', 'القص', 5, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'APPLICATION', 'التركيب / الكبس', 6, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_REGISTRATION', 'تسجيل الإنتاج', 7, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'SUBLIMATION', 'طباعة سبلميشن', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'DESIGN_PREP', 'تجهيز التصميم', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SUBLIMATION';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PAPER_PRINTING', 'طباعة الورق', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SUBLIMATION';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRESSING', 'الكبس', 3, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SUBLIMATION';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_REGISTRATION', 'تسجيل الإنتاج', 4, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'SUBLIMATION';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'HEAT_PRESS', 'كبس للغير', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'RECEIVE', 'استلام الطبعات والقطع', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'HEAT_PRESS';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRESSING', 'الكبس', 2, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'HEAT_PRESS';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRODUCTION_REGISTRATION', 'تسجيل الإنتاج', 3, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'HEAT_PRESS';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'DTF_PAPER', 'ورق DTF', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'MATERIAL_PREP', 'تجهيز الخامة', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FILE_PREP', 'تجهيز الملف', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRINTING', 'الطباعة', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'CONSUMPTION', 'تسجيل الخامة المستهلكة', 4, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'COMPLETED', 'جاهز للتسليم', 5, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'DTF_PAPER';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'VINYL_PAPER', 'ورق فينيل', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'MATERIAL_PREP', 'تجهيز الخامة', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'FILE_PREP', 'تجهيز الملف', 2, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PRINTING', 'القص / الطباعة', 3, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'CONSUMPTION', 'تسجيل الخامة المستهلكة', 4, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL_PAPER';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'COMPLETED', 'جاهز للتسليم', 5, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'VINYL_PAPER';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'READY_PRODUCT', 'منتج جاهز (نقاط البيع)', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PREPARE', 'تجهيز الطلب', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'READY_PRODUCT';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PACKED', 'تغليف وجاهز للتسليم', 2, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'READY_PRODUCT';
INSERT INTO "workflow_templates" ("id", "service_type", "name", "updated_at") VALUES (gen_random_uuid(), 'RAW_MATERIAL', 'بيع خامات', CURRENT_TIMESTAMP);
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PREPARE', 'تجهيز الكمية', 1, true, true, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'RAW_MATERIAL';
INSERT INTO "workflow_template_stages" ("id", "template_id", "code", "label", "position", "is_active", "before_production", "only_with_dependents", "updated_at") SELECT gen_random_uuid(), id, 'PACKED', 'جاهز للتسليم', 2, true, false, false, CURRENT_TIMESTAMP FROM "workflow_templates" WHERE "service_type" = 'RAW_MATERIAL';
