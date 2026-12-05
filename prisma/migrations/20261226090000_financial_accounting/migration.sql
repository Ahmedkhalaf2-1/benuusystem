-- AlterEnum
ALTER TYPE "MonthlyCloseStatus" ADD VALUE 'CLOSED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentMethod" ADD VALUE 'VODAFONE_CASH';
ALTER TYPE "PaymentMethod" ADD VALUE 'CUSTOMER_CREDIT';
ALTER TYPE "PaymentMethod" ADD VALUE 'SUPPLIER_CREDIT';

-- AlterTable
ALTER TABLE "general_expenses" ADD COLUMN     "attachment_id" UUID,
ADD COLUMN     "category_option_id" UUID,
ADD COLUMN     "department_id" UUID,
ADD COLUMN     "is_capital" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "monthly_closes" ADD COLUMN     "locked_at" TIMESTAMPTZ(3),
ADD COLUMN     "locked_by_id" UUID,
ADD COLUMN     "policy" JSONB;

-- AlterTable
ALTER TABLE "order_costs" ADD COLUMN     "allocation_method" VARCHAR(20),
ADD COLUMN     "attachment_id" UUID,
ADD COLUMN     "duplicate_confirmed_at" TIMESTAMPTZ(3),
ADD COLUMN     "source_id" UUID,
ADD COLUMN     "source_type" VARCHAR(30);

-- AlterTable
ALTER TABLE "order_payments" ADD COLUMN     "attachment_id" UUID,
ADD COLUMN     "receipt_id" UUID,
ADD COLUMN     "reference" VARCHAR(80);

-- AlterTable
ALTER TABLE "outgoing_payments" ADD COLUMN     "attachment_id" UUID,
ADD COLUMN     "procurement_id" UUID,
ADD COLUMN     "reference" VARCHAR(80),
ADD COLUMN     "supplier_payment_id" UUID;

-- CreateTable
CREATE TABLE "financial_attachments" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(30) NOT NULL,
    "storage_key" VARCHAR(120) NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "mime_type" VARCHAR(60) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "original_name" VARCHAR(200) NOT NULL,
    "uploaded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "financial_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_receipts" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "paid_at" DATE NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "account_id" UUID,
    "reference" VARCHAR(80),
    "attachment_id" UUID,
    "notes" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "customer_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_credit_entries" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "entry_date" DATE NOT NULL,
    "order_id" UUID,
    "order_payment_id" UUID,
    "receipt_id" UUID,
    "account_id" UUID,
    "method" "PaymentMethod",
    "reference" VARCHAR(80),
    "attachment_id" UUID,
    "reason" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "customer_credit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_payments" (
    "id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "paid_at" DATE NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "account_id" UUID,
    "reference" VARCHAR(80),
    "attachment_id" UUID,
    "notes" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "supplier_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_credit_entries" (
    "id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "entry_date" DATE NOT NULL,
    "source_cost_id" UUID,
    "source_procurement_id" UUID,
    "outgoing_payment_id" UUID,
    "account_id" UUID,
    "method" "PaymentMethod",
    "reference" VARCHAR(80),
    "attachment_id" UUID,
    "reason" VARCHAR(500),
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),
    "voided_by_id" UUID,
    "void_reason" VARCHAR(300),

    CONSTRAINT "supplier_credit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_cost_allocations" (
    "id" UUID NOT NULL,
    "order_cost_id" UUID NOT NULL,
    "order_group_id" UUID NOT NULL,
    "department_id" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" VARCHAR(20) NOT NULL,
    "set_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),

    CONSTRAINT "order_cost_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expense_categories" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "legacy_code" VARCHAR(30) NOT NULL DEFAULT 'OTHER',
    "kind" VARCHAR(20) NOT NULL DEFAULT 'OPERATING',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expense_allocations" (
    "id" UUID NOT NULL,
    "expense_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" VARCHAR(20) NOT NULL,
    "basis" JSONB NOT NULL,
    "set_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),

    CONSTRAINT "expense_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "budget_lines" (
    "id" UUID NOT NULL,
    "month" CHAR(7) NOT NULL,
    "category_id" UUID NOT NULL,
    "department_id" UUID,
    "description" VARCHAR(200) NOT NULL DEFAULT '',
    "amount" DECIMAL(12,2) NOT NULL,
    "notes" VARCHAR(500),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "budget_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "finance_settings" (
    "key" VARCHAR(60) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "finance_settings_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "financial_attachments_sha256_idx" ON "financial_attachments"("sha256");

-- CreateIndex
CREATE UNIQUE INDEX "customer_receipts_idempotency_key_key" ON "customer_receipts"("idempotency_key");

-- CreateIndex
CREATE INDEX "customer_receipts_customer_id_paid_at_idx" ON "customer_receipts"("customer_id", "paid_at");

-- CreateIndex
CREATE UNIQUE INDEX "customer_credit_entries_order_payment_id_key" ON "customer_credit_entries"("order_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_credit_entries_idempotency_key_key" ON "customer_credit_entries"("idempotency_key");

-- CreateIndex
CREATE INDEX "customer_credit_entries_customer_id_entry_date_idx" ON "customer_credit_entries"("customer_id", "entry_date");

-- CreateIndex
CREATE INDEX "customer_credit_entries_order_id_idx" ON "customer_credit_entries"("order_id");

-- CreateIndex
CREATE INDEX "customer_credit_entries_account_id_entry_date_idx" ON "customer_credit_entries"("account_id", "entry_date");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_payments_idempotency_key_key" ON "supplier_payments"("idempotency_key");

-- CreateIndex
CREATE INDEX "supplier_payments_supplier_id_paid_at_idx" ON "supplier_payments"("supplier_id", "paid_at");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_credit_entries_outgoing_payment_id_key" ON "supplier_credit_entries"("outgoing_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_credit_entries_idempotency_key_key" ON "supplier_credit_entries"("idempotency_key");

-- CreateIndex
CREATE INDEX "supplier_credit_entries_supplier_id_entry_date_idx" ON "supplier_credit_entries"("supplier_id", "entry_date");

-- CreateIndex
CREATE INDEX "supplier_credit_entries_account_id_entry_date_idx" ON "supplier_credit_entries"("account_id", "entry_date");

-- CreateIndex
CREATE INDEX "order_cost_allocations_order_cost_id_idx" ON "order_cost_allocations"("order_cost_id");

-- CreateIndex
CREATE INDEX "order_cost_allocations_department_id_idx" ON "order_cost_allocations"("department_id");

-- CreateIndex
CREATE UNIQUE INDEX "expense_categories_name_key" ON "expense_categories"("name");

-- CreateIndex
CREATE INDEX "expense_allocations_expense_id_idx" ON "expense_allocations"("expense_id");

-- CreateIndex
CREATE INDEX "expense_allocations_department_id_idx" ON "expense_allocations"("department_id");

-- CreateIndex
CREATE INDEX "budget_lines_month_idx" ON "budget_lines"("month");

-- CreateIndex
CREATE INDEX "general_expenses_department_id_expense_date_idx" ON "general_expenses"("department_id", "expense_date");

-- CreateIndex
CREATE UNIQUE INDEX "order_costs_source_type_source_id_key" ON "order_costs"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "order_payments_receipt_id_idx" ON "order_payments"("receipt_id");

-- CreateIndex
CREATE INDEX "outgoing_payments_procurement_id_idx" ON "outgoing_payments"("procurement_id");

-- CreateIndex
CREATE INDEX "outgoing_payments_supplier_payment_id_idx" ON "outgoing_payments"("supplier_payment_id");

-- AddForeignKey
ALTER TABLE "order_payments" ADD CONSTRAINT "order_payments_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "customer_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_payments" ADD CONSTRAINT "order_payments_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_category_option_id_fkey" FOREIGN KEY ("category_option_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_expenses" ADD CONSTRAINT "general_expenses_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outgoing_payments" ADD CONSTRAINT "outgoing_payments_procurement_id_fkey" FOREIGN KEY ("procurement_id") REFERENCES "procurements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outgoing_payments" ADD CONSTRAINT "outgoing_payments_supplier_payment_id_fkey" FOREIGN KEY ("supplier_payment_id") REFERENCES "supplier_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outgoing_payments" ADD CONSTRAINT "outgoing_payments_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monthly_closes" ADD CONSTRAINT "monthly_closes_locked_by_id_fkey" FOREIGN KEY ("locked_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_attachments" ADD CONSTRAINT "financial_attachments_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_order_payment_id_fkey" FOREIGN KEY ("order_payment_id") REFERENCES "order_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "customer_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_source_cost_id_fkey" FOREIGN KEY ("source_cost_id") REFERENCES "order_costs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_source_procurement_id_fkey" FOREIGN KEY ("source_procurement_id") REFERENCES "procurements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_outgoing_payment_id_fkey" FOREIGN KEY ("outgoing_payment_id") REFERENCES "outgoing_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "financial_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_voided_by_id_fkey" FOREIGN KEY ("voided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_cost_allocations" ADD CONSTRAINT "order_cost_allocations_order_cost_id_fkey" FOREIGN KEY ("order_cost_id") REFERENCES "order_costs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_cost_allocations" ADD CONSTRAINT "order_cost_allocations_order_group_id_fkey" FOREIGN KEY ("order_group_id") REFERENCES "order_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_cost_allocations" ADD CONSTRAINT "order_cost_allocations_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_cost_allocations" ADD CONSTRAINT "order_cost_allocations_set_by_id_fkey" FOREIGN KEY ("set_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_allocations" ADD CONSTRAINT "expense_allocations_expense_id_fkey" FOREIGN KEY ("expense_id") REFERENCES "general_expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_allocations" ADD CONSTRAINT "expense_allocations_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_allocations" ADD CONSTRAINT "expense_allocations_set_by_id_fkey" FOREIGN KEY ("set_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "budget_lines" ADD CONSTRAINT "budget_lines_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "budget_lines" ADD CONSTRAINT "budget_lines_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "budget_lines" ADD CONSTRAINT "budget_lines_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "finance_settings" ADD CONSTRAINT "finance_settings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── Phase 3 integrity rules (hand-written) ─────────────
-- New enum values (above) are NOT used in this migration: PostgreSQL forbids
-- using a value added in the same transaction.

-- Inventory-derived cost rows carry their source; a return/reversal posts its
-- own NEGATIVE row (explicit reversal — history is never rewritten). Manual
-- costs stay strictly positive.
ALTER TABLE "order_costs" DROP CONSTRAINT "order_costs_amount_positive";
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_amount_positive"
  CHECK ("amount" > 0 OR ("source_type" IS NOT NULL AND "amount" <> 0));
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_source_pair" CHECK (("source_type" IS NULL) = ("source_id" IS NULL));
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_source_known" CHECK ("source_type" IS NULL OR "source_type" IN ('INVENTORY_MOVEMENT'));
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_source_booked" CHECK ("source_type" IS NULL OR ("is_draft" = false AND "supplier_id" IS NULL));
ALTER TABLE "order_costs" ADD CONSTRAINT "order_costs_allocation_method" CHECK ("allocation_method" IS NULL OR "allocation_method" IN ('ITEM_VALUE', 'EQUAL_ITEMS', 'MANUAL'));

-- A payment out pays exactly ONE thing (now also an inventory purchase).
ALTER TABLE "outgoing_payments" DROP CONSTRAINT "outgoing_payments_exactly_one_target";
ALTER TABLE "outgoing_payments" ADD CONSTRAINT "outgoing_payments_exactly_one_target"
  CHECK (num_nonnulls("order_cost_id", "expense_id", "worker_id", "procurement_id") = 1);

ALTER TABLE "customer_receipts" ADD CONSTRAINT "customer_receipts_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_kind" CHECK ("kind" IN ('ADVANCE', 'FROM_ORDER', 'APPLY', 'REFUND'));
ALTER TABLE "customer_credit_entries" ADD CONSTRAINT "customer_credit_entries_shape" CHECK (
  ("kind" = 'ADVANCE' AND "order_id" IS NULL AND "order_payment_id" IS NULL) OR
  ("kind" = 'FROM_ORDER' AND "order_id" IS NOT NULL AND "account_id" IS NULL AND "order_payment_id" IS NULL) OR
  ("kind" = 'APPLY' AND "order_id" IS NOT NULL AND "order_payment_id" IS NOT NULL AND "account_id" IS NULL) OR
  ("kind" = 'REFUND' AND "order_payment_id" IS NULL));
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_kind" CHECK ("kind" IN ('APPLY', 'REFUND'));
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_one_source" CHECK (num_nonnulls("source_cost_id", "source_procurement_id") = 1);
ALTER TABLE "supplier_credit_entries" ADD CONSTRAINT "supplier_credit_entries_shape" CHECK (
  ("kind" = 'APPLY' AND "outgoing_payment_id" IS NOT NULL AND "account_id" IS NULL) OR
  ("kind" = 'REFUND' AND "outgoing_payment_id" IS NULL));
ALTER TABLE "order_cost_allocations" ADD CONSTRAINT "order_cost_allocations_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "expense_allocations" ADD CONSTRAINT "expense_allocations_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "expense_allocations" ADD CONSTRAINT "expense_allocations_method" CHECK ("method" IN ('EQUAL', 'PERCENT', 'REVENUE', 'DIRECT_COST', 'MANUAL'));
ALTER TABLE "budget_lines" ADD CONSTRAINT "budget_lines_amount_non_negative" CHECK ("amount" >= 0);
ALTER TABLE "budget_lines" ADD CONSTRAINT "budget_lines_month_format" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_kind" CHECK ("kind" IN ('OPERATING', 'FIXED', 'CAPITAL'));
ALTER TABLE "financial_attachments" ADD CONSTRAINT "financial_attachments_kind" CHECK ("kind" IN ('PAYMENT_PROOF', 'SUPPLIER_DOCUMENT', 'EXPENSE_RECEIPT', 'OTHER'));
CREATE UNIQUE INDEX "budget_lines_month_category_department_description_key" ON "budget_lines" ("month", "category_id", COALESCE("department_id", '00000000-0000-0000-0000-000000000000'::uuid), "description");

-- The final (locking) close is a new close event.
ALTER TABLE "monthly_close_events" DROP CONSTRAINT "monthly_close_events_action";
ALTER TABLE "monthly_close_events" ADD CONSTRAINT "monthly_close_events_action" CHECK ("action" IN ('CONFIRMED', 'REOPENED', 'CLOSED'));

-- Configurable expense categories, seeded from the existing fixed list (same labels).
INSERT INTO "expense_categories" ("id", "name", "legacy_code", "kind") VALUES
  (gen_random_uuid(), 'إيجار', 'RENT', 'FIXED'),
  (gen_random_uuid(), 'كهرباء', 'ELECTRICITY', 'FIXED'),
  (gen_random_uuid(), 'مياه', 'WATER', 'FIXED'),
  (gen_random_uuid(), 'إنترنت', 'INTERNET', 'FIXED'),
  (gen_random_uuid(), 'صيانة', 'MAINTENANCE', 'OPERATING'),
  (gen_random_uuid(), 'نقل عام', 'TRANSPORT', 'OPERATING'),
  (gen_random_uuid(), 'نظافة', 'CLEANING', 'OPERATING'),
  (gen_random_uuid(), 'مستلزمات', 'SUPPLIES', 'OPERATING'),
  (gen_random_uuid(), 'مصاريف إدارية', 'ADMINISTRATIVE', 'OPERATING'),
  (gen_random_uuid(), 'مرتبات موظفين', 'SALARIES', 'FIXED'),
  (gen_random_uuid(), 'أخرى', 'OTHER', 'OPERATING'),
  (gen_random_uuid(), 'معدات وأصول', 'OTHER', 'CAPITAL');
-- Existing expenses point at the matching category (their enum value is unchanged).
UPDATE "general_expenses" e SET "category_option_id" = c."id"
FROM "expense_categories" c WHERE c."legacy_code" = e."category"::text AND c."kind" <> 'CAPITAL';

-- Backfill: post every costed inventory movement of an order exactly once
-- (source = the movement id). Issues add cost; their reversals and customer
-- returns subtract it. Movements with an unknown cost are NOT posted (they are
-- listed for review by the application), nothing is guessed.
INSERT INTO "order_costs" ("id", "order_id", "order_group_id", "department_id", "category", "description", "material_name",
  "usage_quantity", "usage_unit", "amount", "cost_date", "is_draft", "posted_at", "source_type", "source_id", "notes",
  "idempotency_key", "recorded_by_id", "created_at")
SELECT gen_random_uuid(), m."order_id", m."order_group_id", g."department_id", 'MATERIALS', 'من المخزن: ' || p."name", p."name",
  abs(m."quantity"), m."unit",
  CASE WHEN m."type" IN ('CONSUMPTION', 'POS_SALE') THEN m."total_cost" ELSE -m."total_cost" END,
  m."movement_date", false, m."created_at", 'INVENTORY_MOVEMENT', m."id", 'تكلفة مخزن (حركة ' || m."type" || ')',
  gen_random_uuid(), m."recorded_by_id", m."created_at"
FROM "stock_movements" m
JOIN "product_presets" p ON p."id" = m."product_id"
LEFT JOIN "order_groups" g ON g."id" = m."order_group_id"
LEFT JOIN "stock_movements" r ON r."id" = m."reversal_of_id"
WHERE m."order_id" IS NOT NULL AND m."total_cost" IS NOT NULL AND m."total_cost" <> 0 AND (
  m."type" IN ('CONSUMPTION', 'POS_SALE')
  OR (m."type" = 'REVERSAL' AND r."type" IN ('CONSUMPTION', 'POS_SALE'))
  OR (m."type" = 'RETURN' AND m."quantity" > 0 AND m."procurement_id" IS NULL))
ON CONFLICT ("source_type", "source_id") DO NOTHING;
-- An order whose costs were already closed without these costs needs another review (nothing else changes).
UPDATE "orders" SET "cost_status" = 'NEEDS_REVIEW', "cost_version" = "cost_version" + 1
WHERE "cost_status" = 'CLOSED' AND "id" IN (SELECT "order_id" FROM "order_costs" WHERE "source_type" = 'INVENTORY_MOVEMENT');
