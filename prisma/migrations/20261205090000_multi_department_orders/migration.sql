-- Phase 1 (modification requirements): five operational departments,
-- multi-department invoice items with dynamic specifications, configurable
-- options, placements, the design archive and invoice revisions.
--
-- ADDITIVE ONLY. No existing row is deleted; no existing total, payment,
-- cost, treasury, production or delivery value is changed. The only UPDATEs:
--   * departments.kind (NEW column) on the three seeded departments whose
--     work matches an operational department (EMBROIDERY, PRINTING,
--     GARMENTS → MANUFACTURING). Names, members and items are untouched;
--     «كوفرات» (COVERS) and owner-added departments keep kind NULL.
--   * order_groups.service_type (NEW column) on older items whose work type
--     is unambiguous (same rule as legacyServiceType() in
--     src/lib/orders/services.ts). Used only by work-type access; ambiguous
--     items stay NULL (= not visible to work-type-restricted accounts).
-- Inserts: the departments «طباعة الورق» and «نقاط البيع» (or, if the owner
-- already has a department with that exact name, that department gets the
-- kind instead), and the seeded configurable options.
--
-- Access on deploy: no account gains access. department_members.work_types
-- defaults to {} (= unchanged: every item of the department).


ALTER TABLE "department_members" ADD COLUMN     "work_types" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "departments" ADD COLUMN     "kind" VARCHAR(30);

ALTER TABLE "order_groups" ADD COLUMN     "service_type" VARCHAR(40),
ADD COLUMN     "specs" JSONB;

ALTER TABLE "orders" ADD COLUMN     "code" VARCHAR(40),
ADD COLUMN     "invoice_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "users" ADD COLUMN     "role_template" VARCHAR(30);

CREATE TABLE "option_values" (
    "id" UUID NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "code" VARCHAR(60) NOT NULL,
    "label_ar" VARCHAR(80) NOT NULL,
    "label_en" VARCHAR(80),
    "normalized_label" VARCHAR(80) NOT NULL,
    "parent_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "option_values_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_item_placements" (
    "id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "option_id" UUID NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "label_en" VARCHAR(80),
    "position" INTEGER NOT NULL,
    "quantity" INTEGER,
    "notes" VARCHAR(300),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "order_item_placements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "design_assets" (
    "id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "customer_id" UUID,
    "storage_key" VARCHAR(200) NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "mime_type" VARCHAR(60) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "original_name" VARCHAR(200) NOT NULL,
    "notes" VARCHAR(500),
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "uploaded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(3),
    "archived_by_id" UUID,

    CONSTRAINT "design_assets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_design_links" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "order_group_id" UUID,
    "design_asset_id" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_design_links_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "order_revisions" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "total_before" DECIMAL(12,2) NOT NULL,
    "total_after" DECIMAL(12,2) NOT NULL,
    "paid_at_change" DECIMAL(12,2) NOT NULL,
    "reason" VARCHAR(300),
    "changed_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_revisions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "option_values_category_is_active_sort_order_idx" ON "option_values"("category", "is_active", "sort_order");

CREATE UNIQUE INDEX "option_values_category_code_key" ON "option_values"("category", "code");

CREATE INDEX "order_item_placements_option_id_idx" ON "order_item_placements"("option_id");

CREATE UNIQUE INDEX "order_item_placements_order_group_id_option_id_key" ON "order_item_placements"("order_group_id", "option_id");

CREATE INDEX "design_assets_customer_id_created_at_idx" ON "design_assets"("customer_id", "created_at");

CREATE INDEX "design_assets_sha256_idx" ON "design_assets"("sha256");

CREATE INDEX "design_assets_created_at_idx" ON "design_assets"("created_at");

CREATE INDEX "order_design_links_order_id_idx" ON "order_design_links"("order_id");

CREATE INDEX "order_design_links_order_group_id_idx" ON "order_design_links"("order_group_id");

CREATE INDEX "order_design_links_design_asset_id_idx" ON "order_design_links"("design_asset_id");

CREATE UNIQUE INDEX "order_revisions_order_id_version_key" ON "order_revisions"("order_id", "version");

CREATE UNIQUE INDEX "departments_kind_key" ON "departments"("kind");

CREATE INDEX "order_groups_service_type_idx" ON "order_groups"("service_type");

CREATE UNIQUE INDEX "orders_code_key" ON "orders"("code");

ALTER TABLE "option_values" ADD CONSTRAINT "option_values_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "option_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "option_values" ADD CONSTRAINT "option_values_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_item_placements" ADD CONSTRAINT "order_item_placements_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "order_item_placements" ADD CONSTRAINT "order_item_placements_option_id_fkey" FOREIGN KEY ("option_id") REFERENCES "option_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "design_assets" ADD CONSTRAINT "design_assets_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "design_assets" ADD CONSTRAINT "design_assets_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "design_assets" ADD CONSTRAINT "design_assets_archived_by_id_fkey" FOREIGN KEY ("archived_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_design_links" ADD CONSTRAINT "order_design_links_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_design_links" ADD CONSTRAINT "order_design_links_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "order_design_links" ADD CONSTRAINT "order_design_links_design_asset_id_fkey" FOREIGN KEY ("design_asset_id") REFERENCES "design_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_design_links" ADD CONSTRAINT "order_design_links_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_revisions" ADD CONSTRAINT "order_revisions_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "order_revisions" ADD CONSTRAINT "order_revisions_changed_by_id_fkey" FOREIGN KEY ("changed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Duplicate options: same category + parent + normalized label (NULL parent counts as one value).
CREATE UNIQUE INDEX "option_values_category_parent_label_key" ON "option_values" ("category", COALESCE("parent_id", '00000000-0000-0000-0000-000000000000'::uuid), "normalized_label");
-- The same design linked twice to the same order/item.
CREATE UNIQUE INDEX "order_design_links_unique_key" ON "order_design_links" ("order_id", COALESCE("order_group_id", '00000000-0000-0000-0000-000000000000'::uuid), "design_asset_id");

-- Guards (existing rows satisfy them: the columns are new / NULL).
ALTER TABLE "departments" ADD CONSTRAINT "departments_kind_check" CHECK ("kind" IS NULL OR "kind" IN ('EMBROIDERY', 'PRINTING', 'PAPER_PRINTING', 'MANUFACTURING', 'POINT_OF_SALE'));
ALTER TABLE "orders" ADD CONSTRAINT "orders_code_check" CHECK ("code" IS NULL OR ("code" = upper("code") AND length(btrim("code")) > 0));
ALTER TABLE "orders" ADD CONSTRAINT "orders_invoice_version_check" CHECK ("invoice_version" >= 0);
ALTER TABLE "order_item_placements" ADD CONSTRAINT "order_item_placements_quantity_check" CHECK ("quantity" IS NULL OR "quantity" > 0);
ALTER TABLE "order_item_placements" ADD CONSTRAINT "order_item_placements_position_check" CHECK ("position" > 0);
ALTER TABLE "design_assets" ADD CONSTRAINT "design_assets_size_check" CHECK ("size_bytes" > 0);
ALTER TABLE "design_assets" ADD CONSTRAINT "design_assets_kind_check" CHECK ("kind" IN ('DESIGN', 'PRODUCT_IMAGE', 'REFERENCE', 'ATTACHMENT'));
ALTER TABLE "option_values" ADD CONSTRAINT "option_values_label_check" CHECK (length(btrim("label_ar")) > 0 AND length("normalized_label") > 0);
ALTER TABLE "option_values" ADD CONSTRAINT "option_values_not_own_parent" CHECK ("parent_id" IS NULL OR "parent_id" <> "id");
ALTER TABLE "order_revisions" ADD CONSTRAINT "order_revisions_version_check" CHECK ("version" > 0);

-- ───────────── Backfill: operational department of the seeded departments ─────────────
UPDATE "departments" SET "kind" = 'EMBROIDERY' WHERE "key" = 'EMBROIDERY' AND "kind" IS NULL;
UPDATE "departments" SET "kind" = 'PRINTING' WHERE "key" = 'PRINTING' AND "kind" IS NULL;
UPDATE "departments" SET "kind" = 'MANUFACTURING' WHERE "key" = 'GARMENTS' AND "kind" IS NULL;

-- A department the owner already created with the exact name takes the kind;
-- otherwise the department is created.
UPDATE "departments" SET "kind" = 'PAPER_PRINTING'
  WHERE "name" = 'طباعة الورق' AND "kind" IS NULL AND NOT EXISTS (SELECT 1 FROM "departments" WHERE "kind" = 'PAPER_PRINTING');
INSERT INTO "departments" ("id", "key", "kind", "name", "sort_order", "updated_at")
  SELECT gen_random_uuid(), 'PAPER_PRINTING', 'PAPER_PRINTING', 'طباعة الورق', COALESCE(MAX("sort_order"), 0) + 1, CURRENT_TIMESTAMP FROM "departments"
  HAVING NOT EXISTS (SELECT 1 FROM "departments" WHERE "kind" = 'PAPER_PRINTING' OR "key" = 'PAPER_PRINTING');
UPDATE "departments" SET "kind" = 'POINT_OF_SALE'
  WHERE "name" = 'نقاط البيع' AND "kind" IS NULL AND NOT EXISTS (SELECT 1 FROM "departments" WHERE "kind" = 'POINT_OF_SALE');
INSERT INTO "departments" ("id", "key", "kind", "name", "sort_order", "updated_at")
  SELECT gen_random_uuid(), 'POINT_OF_SALE', 'POINT_OF_SALE', 'نقاط البيع', COALESCE(MAX("sort_order"), 0) + 1, CURRENT_TIMESTAMP FROM "departments"
  HAVING NOT EXISTS (SELECT 1 FROM "departments" WHERE "kind" = 'POINT_OF_SALE' OR "key" = 'POINT_OF_SALE');

-- ───────────── Backfill: work type of older items (unambiguous only) ─────────────
UPDATE "order_groups" g SET "service_type" = CASE
    WHEN g."work_kind" = 'DTF_PAPER' THEN 'DTF_PAPER'
    WHEN g."work_kind" = 'VINYL_PAPER' THEN 'VINYL_PAPER'
    WHEN g."work_kind" = 'RAW_MATERIALS' THEN 'RAW_MATERIAL'
    WHEN g."work_kind" = 'EMBROIDERY_FOR_OTHERS' THEN 'EMBROIDERY'
    WHEN g."work_kind" = 'HEAT_PRESS_FOR_OTHERS' THEN 'HEAT_PRESS'
    WHEN g."work_kind" = 'PRINT_FOR_OTHERS' AND g."variant" = 'DTF' THEN 'DTF'
    WHEN g."work_kind" = 'PRINT_FOR_OTHERS' AND g."variant" = 'VINYL' THEN 'VINYL'
    WHEN g."work_kind" = 'PRINT_FOR_OTHERS' AND g."variant" = 'SILK_SCREEN' THEN 'SILKSCREEN'
    WHEN g."work_kind" = 'PRINT_FOR_OTHERS' AND g."variant" = 'SUBLIMATION' THEN 'SUBLIMATION'
    ELSE NULL END
  WHERE g."service_type" IS NULL AND g."work_kind" IS NOT NULL;
UPDATE "order_groups" g SET "service_type" = CASE o."operation"
    WHEN 'DTF' THEN 'DTF' WHEN 'EMBROIDERY' THEN 'EMBROIDERY' WHEN 'VINYL' THEN 'VINYL'
    WHEN 'SUBLIMATION' THEN 'SUBLIMATION' WHEN 'SCREEN_PRINT' THEN 'SILKSCREEN' WHEN 'MANUFACTURING' THEN 'GARMENT'
    ELSE NULL END
  FROM "order_group_operations" o
  WHERE o."group_id" = g."id" AND g."service_type" IS NULL AND g."work_kind" IS NULL
    AND (SELECT count(*) FROM "order_group_operations" x WHERE x."group_id" = g."id") = 1;

-- ───────────── Seeded configurable options (src/lib/options/categories.ts) ─────────────
INSERT INTO "option_values" ("id", "category", "code", "label_ar", "label_en", "normalized_label", "is_system", "sort_order", "updated_at") VALUES
  (gen_random_uuid(), 'THREAD_TYPE', 'POLYESTER', 'خيط بوليستر', 'Polyester', 'خيط بوليستر', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_TYPE', 'COTTON', 'خيط قطن', 'Cotton', 'خيط قطن', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_TYPE', 'METALLIC', 'خيط ميتاليك', 'Metallic', 'خيط ميتاليك', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'WHITE', 'أبيض', 'White', 'ابيض', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'BLACK', 'أسود', 'Black', 'اسود', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'RED', 'أحمر', 'Red', 'احمر', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'NAVY', 'كحلي', 'Navy', 'كحلي', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'GOLD', 'دهبي', 'Gold', 'دهبي', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'THREAD_COLOR', 'SILVER', 'فضي', 'Silver', 'فضي', true, 6, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'PUFF', 'بف', 'Puff', 'بف', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'RUBBER', 'رابر', 'Rubber', 'رابر', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'GLOW', 'فسفوري (Glow)', 'Glow', 'فسفوري (glow)', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'REFLECTIVE', 'عاكس', 'Reflective', 'عاكس', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'PU', 'PU', 'PU', 'pu', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_TYPE', 'PVC', 'PVC', 'PVC', 'pvc', true, 6, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_COLOR', 'WHITE', 'أبيض', 'White', 'ابيض', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_COLOR', 'BLACK', 'أسود', 'Black', 'اسود', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_COLOR', 'RED', 'أحمر', 'Red', 'احمر', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_COLOR', 'GOLD', 'دهبي', 'Gold', 'دهبي', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'VINYL_COLOR', 'SILVER', 'فضي', 'Silver', 'فضي', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'DTF_PASS', 'PASS_4', '4 Pass', '4 Pass', '4 pass', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'DTF_PASS', 'PASS_6_80', '6 Pass 80%', '6 Pass 80%', '6 pass 80%', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'DTF_PASS', 'PASS_6_100', '6 Pass 100%', '6 Pass 100%', '6 pass 100%', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SILK_INK', 'WATER_BASE', 'ووتر بيز', 'Water Base', 'ووتر بيز', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SILK_INK', 'PLASTISOL', 'بلاستيزول', 'Plastisol', 'بلاستيزول', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SILK_EFFECT', 'REGULAR', 'عادي', 'Regular', 'عادي', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SILK_EFFECT', 'PUFF', 'بف', 'Puff', 'بف', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SILK_EFFECT', 'RUBBER', 'رابر', 'Rubber', 'رابر', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SUBLIMATION_OPTION', 'ALL_OVER', 'طباعة كاملة (All over)', 'All over', 'طباعه كامله (all over)', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SUBLIMATION_OPTION', 'PARTIAL', 'طباعة جزئية', 'Partial', 'طباعه جزئيه', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'TSHIRT', 'تيشيرت', 'T-shirt', 'تيشيرت', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'HOODIE', 'هودي', 'Hoodie', 'هودي', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'JACKET', 'جاكيت', 'Jacket', 'جاكيت', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'BASEBALL_JACKET', 'جاكيت بيسبول', 'Baseball Jacket', 'جاكيت بيسبول', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'SWEATSHIRT', 'سويت شيرت', 'Sweatshirt', 'سويت شيرت', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PRODUCT_TYPE', 'SWEATBAND', 'سويت باند', 'Sweatband', 'سويت باند', true, 6, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FIT', 'REGULAR', 'عادي (Regular)', 'Regular', 'عادي (regular)', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FIT', 'OVERSIZE', 'أوفر سايز', 'Oversize', 'اوفر سايز', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FIT', 'SLIM', 'سليم', 'Slim', 'سليم', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_TYPE', 'COTTON', 'قطن', 'Cotton', 'قطن', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_TYPE', 'MILTON', 'ميلتون', 'Milton', 'ميلتون', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_TYPE', 'POLYESTER', 'بوليستر', 'Polyester', 'بوليستر', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_TYPE', 'LYCRA', 'ليكرا', 'Lycra', 'ليكرا', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_COLOR', 'WHITE', 'أبيض', 'White', 'ابيض', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_COLOR', 'BLACK', 'أسود', 'Black', 'اسود', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_COLOR', 'NAVY', 'كحلي', 'Navy', 'كحلي', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'FABRIC_COLOR', 'GRAY', 'رمادي', 'Gray', 'رمادي', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'LEFT_CHEST', 'صدر شمال', 'Left Chest', 'صدر شمال', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'RIGHT_CHEST', 'صدر يمين', 'Right Chest', 'صدر يمين', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'RIGHT_SLEEVE', 'كم يمين', 'Right Sleeve', 'كم يمين', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'LEFT_SLEEVE', 'كم شمال', 'Left Sleeve', 'كم شمال', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'CENTER_CHEST', 'نص الصدر', 'Center Chest', 'نص الصدر', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'UPPER_BACK', 'ضهر فوق', 'Upper Back', 'ضهر فوق', true, 6, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'LOWER_BACK', 'ضهر تحت', 'Lower Back', 'ضهر تحت', true, 7, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PLACEMENT', 'CENTER_BACK', 'نص الضهر', 'Center Back', 'نص الضهر', true, 8, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'XS', 'XS', 'XS', 'xs', true, 1, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'S', 'S', 'S', 's', true, 2, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'M', 'M', 'M', 'm', true, 3, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'L', 'L', 'L', 'l', true, 4, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'XL', 'XL', 'XL', 'xl', true, 5, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SIZE', 'XXL', 'XXL', 'XXL', 'xxl', true, 6, CURRENT_TIMESTAMP)
;
