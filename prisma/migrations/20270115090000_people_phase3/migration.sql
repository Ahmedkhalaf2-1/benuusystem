-- AlterTable
ALTER TABLE "department_members" ADD COLUMN     "can_record_delivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_accounting" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_costs" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_expenses" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_inventory" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_order_details" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "can_view_purchases" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "avatar_key" VARCHAR(200),
ADD COLUMN     "job_title" VARCHAR(80);

-- AlterTable
ALTER TABLE "workers" ADD COLUMN     "department_id" UUID,
ADD COLUMN     "hourly_rate" DECIMAL(12,2),
ADD COLUMN     "shift_end" VARCHAR(5),
ADD COLUMN     "shift_start" VARCHAR(5),
ADD COLUMN     "user_id" UUID;

-- CreateTable
CREATE TABLE "attendance_records" (
    "id" UUID NOT NULL,
    "worker_id" UUID NOT NULL,
    "work_date" DATE NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'PRESENT',
    "check_in_at" TIMESTAMPTZ(3),
    "check_out_at" TIMESTAMPTZ(3),
    "scheduled_minutes" INTEGER,
    "worked_minutes" INTEGER,
    "late_minutes" INTEGER NOT NULL DEFAULT 0,
    "workday_id" UUID,
    "notes" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_runs" (
    "id" UUID NOT NULL,
    "worker_id" UUID NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "earned" DECIMAL(12,2) NOT NULL,
    "adjustments" DECIMAL(12,2) NOT NULL,
    "advances" DECIMAL(12,2) NOT NULL,
    "approved_net" DECIMAL(12,2) NOT NULL,
    "approved_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by_id" UUID NOT NULL,
    "notes" VARCHAR(500),

    CONSTRAINT "payroll_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_adjustments" (
    "id" UUID NOT NULL,
    "worker_id" UUID NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "recorded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMPTZ(3),

    CONSTRAINT "payroll_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_settings" (
    "key" VARCHAR(60) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "system_settings_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "attendance_records_workday_id_key" ON "attendance_records"("workday_id");

-- CreateIndex
CREATE INDEX "attendance_records_work_date_idx" ON "attendance_records"("work_date");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_records_worker_id_work_date_key" ON "attendance_records"("worker_id", "work_date");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_runs_worker_id_month_key" ON "payroll_runs"("worker_id", "month");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_adjustments_idempotency_key_key" ON "payroll_adjustments"("idempotency_key");

-- CreateIndex
CREATE INDEX "payroll_adjustments_worker_id_month_idx" ON "payroll_adjustments"("worker_id", "month");

-- CreateIndex
CREATE UNIQUE INDEX "workers_user_id_key" ON "workers"("user_id");

-- AddForeignKey
ALTER TABLE "workers" ADD CONSTRAINT "workers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workers" ADD CONSTRAINT "workers_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_status_check" CHECK ("status" IN ('PRESENT', 'ABSENT'));
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_times_check" CHECK ("check_out_at" IS NULL OR ("check_in_at" IS NOT NULL AND "check_out_at" > "check_in_at"));
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_month_check" CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_month_check" CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE "workers" ADD CONSTRAINT "workers_shift_check" CHECK (("shift_start" IS NULL OR "shift_start" ~ '^([01]\d|2[0-3]):[0-5]\d$') AND ("shift_end" IS NULL OR "shift_end" ~ '^([01]\d|2[0-3]):[0-5]\d$'));
-- Existing memberships keep what they could already see: viewing the department work included order details.
UPDATE "department_members" SET "can_view_order_details" = true WHERE "can_view_work" = true;
