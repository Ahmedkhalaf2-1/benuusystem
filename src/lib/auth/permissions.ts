import type { Role } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";

/**
 * Permission-based authorization. Code checks permissions, never roles.
 *
 * - OWNER_ADMIN has every permission, always.
 * - STAFF has exactly the permissions the owner granted on their account
 *   (`User.permissions`), deny by default. A granted key only counts when it is
 *   staff-grantable AND every permission it depends on is granted too, so a
 *   stale or hand-edited row can never widen access.
 * - Reading never implies writing, and seeing an order never implies seeing
 *   its prices. Dependencies only go the other way: a write needs its read
 *   (you cannot record a delivery on an order you cannot see).
 *
 * Permissions are loaded from the database on every request together with
 * the session, so a reduction takes effect on the very next request.
 */
export const PERMISSIONS = [
  /** Operational home screen. Every signed-in account has it. */
  "dashboard:view",
  "users:manage",
  "audit-logs:view",
  // Customers
  "customers:view",
  /** Customer phone numbers. */
  "customers:view-contact",
  "customers:manage",
  // Orders
  /** Orders the account may see under each order's visibility, without money. */
  "orders:view",
  /** Order totals, item prices, paid and outstanding. */
  "orders:view-prices",
  "orders:create",
  "orders:edit",
  /** Changing the agreed price of an existing order (financial correction). */
  "orders:edit-price",
  "orders:cancel",
  /** «حذف الأوردر»: archive an untouched order (never a real delete). */
  "orders:archive",
  /** Changing who may see an order («ظهور الأوردر للعمال»). */
  "orders:manage-access",
  // Production & delivery (physical pieces — no money)
  "production:view",
  "production:record",
  "deliveries:view",
  "deliveries:record",
  /** Voiding wrong production / ready / delivery records (owner). */
  "production:correct",
  // Payments
  /** Customer payment history on an order. */
  "payments:view",
  "payments:record",
  /** Voiding a recorded payment (financial correction). */
  "payments:void",
  // Suppliers, order costs, general expenses, money paid out
  "suppliers:view",
  "suppliers:manage",
  "costs:view",
  "costs:record",
  "expenses:view",
  "expenses:record",
  /** Paying (part of) a recorded cost or expense. */
  "payables:pay",
  /** Voiding order costs, general expenses and money paid out (owner). */
  "finance:void",
  /** Supplier balances (what we owe each supplier). */
  "suppliers:view-balances",
  /** Company-wide money figures for this month (dashboard money card). */
  "finance:view-summary",
  /** Detailed accounting reports under /accounts (owner). */
  "finance:reports",
  /** Treasury: account balances, ledger, transfers, owner capital/drawings, reconciliation (owner). */
  "treasury:manage",
  /** Customer financial documents: order invoices, order summaries, account statements (PDF). */
  "documents:customer-financial",
  // Workers (payroll records — not app accounts)
  /** Worker names/jobs — enough to pick a worker when recording work. */
  "workers:view",
  /** Add/edit workers, including their daily wage. */
  "workers:manage",
  /** Wages, earnings, payments, balances. */
  "workers:view-pay",
  /** Paying wages and advances. */
  "workers:pay",
  /** Recording attendance (يومية) and output (شغل). Never shows money. */
  "work:record",
  /** Voiding wrong attendance / output records (owner). */
  "workers:correct",
  /** Labour cost per order. */
  "labor:view",
  // Configuration & invoices (multi-department orders)
  /** «+»: add a new choice (thread colour, vinyl type, placement…) while creating an order. */
  "options:add",
  /** Settings of the configurable choices: rename, deactivate, reorder. */
  "options:manage",
  /** «تعديل الفاتورة»: change item prices / invoice total of an existing order (never below what was paid). */
  "invoices:edit",
  /** Design archive housekeeping: archive (hide) designs, edit their titles. */
  "designs:manage",
  // Inventory & production (Phase 2)
  /** Products, stock balances, movements and requirements — quantities only, never costs. */
  "inventory:view",
  /** Unit costs, stock value, purchase prices and supplier obligations of inventory. */
  "inventory:view-costs",
  /** Add / edit inventory products. */
  "inventory:manage",
  /** Receive purchased goods into stock. */
  "inventory:receive",
  /** Opening balances, stock-count adjustments, returns and reversals (audited). */
  "inventory:adjust",
  /** Record material consumed by an order item. */
  "inventory:consume",
  /** Purchase requests to suppliers for material requirements. */
  "procurement:manage",
  /** Edit production workflow templates (settings). */
  "workflows:configure",
  /** «متابعة أوردرات DTF» (quantities; money parts need prices / costs permissions too). */
  "dtf:track",
  // Financial & accounting (Phase 3)
  /** Customer balances, statements and customer credit. */
  "customers:view-balances",
  /** Refunds to customers, customer credit, invoice reductions below what was collected. */
  "payments:refund",
  /** Treasury balances (read only). */
  "treasury:view",
  /** Transfers between treasury accounts. */
  "treasury:transfer",
  /** Close / reopen an order's costs; post inventory costs (reconciliation). */
  "costs:close",
  /** Fixed costs and monthly budgets. */
  "budgets:manage",
  /** Expense allocation policy and allocations of general expenses. */
  "allocations:configure",
  /** Department profitability (company-wide view of every department). */
  "finance:department-profit",
  /** Close / reopen accounting months. */
  "periods:close",
  /** Download financial CSV exports. */
  "finance:export",
  /**
   * Phase 3 — delegated account management («مدير مفوّض»): manage STAFF
   * accounts only, granting at most the permissions the manager holds.
   * Never owners, partners, other managers or themselves.
   */
  "users:delegate",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Every signed-in account gets these. */
const BASE_PERMISSIONS: readonly Permission[] = ["dashboard:view"];

/**
 * Permissions the owner may grant to a staff account. Everything else
 * (account management, financial corrections, wages, supplier balances,
 * order visibility…) stays owner-only and is ignored if found on a staff row.
 */
export const STAFF_GRANTABLE = [
  "orders:view",
  "orders:view-prices",
  "orders:create",
  "orders:edit",
  "orders:archive",
  "production:view",
  "production:record",
  "deliveries:view",
  "deliveries:record",
  "customers:view",
  "customers:view-contact",
  "customers:manage",
  "payments:view",
  "payments:record",
  "costs:view",
  "costs:record",
  "expenses:view",
  "expenses:record",
  "suppliers:view",
  "suppliers:manage",
  "payables:pay",
  "workers:view",
  "work:record",
  "finance:view-summary",
  "documents:customer-financial",
  "options:add",
  "options:manage",
  "invoices:edit",
  "designs:manage",
  "inventory:view",
  "inventory:view-costs",
  "inventory:manage",
  "inventory:receive",
  "inventory:adjust",
  "inventory:consume",
  "procurement:manage",
  "workflows:configure",
  "dtf:track",
  "customers:view-balances",
  "payments:refund",
  "treasury:view",
  "treasury:transfer",
  "costs:close",
  "budgets:manage",
  "allocations:configure",
  "finance:department-profit",
  "periods:close",
  "finance:export",
  "users:delegate",
] as const satisfies readonly Permission[];

export type GrantablePermission = (typeof STAFF_GRANTABLE)[number];

/**
 * What each grantable permission needs to be useful and safe. A write needs
 * its read; anything that shows money on an order needs order prices.
 * Never the reverse: a read never brings a write with it.
 */
export const PERMISSION_REQUIRES: Partial<Record<GrantablePermission, readonly GrantablePermission[]>> = {
  "orders:view-prices": ["orders:view"],
  "orders:create": ["orders:view", "orders:view-prices", "customers:view"],
  "orders:edit": ["orders:view", "orders:view-prices"],
  "orders:archive": ["orders:view"],
  "production:view": ["orders:view"],
  "production:record": ["production:view"],
  "deliveries:view": ["orders:view"],
  "deliveries:record": ["deliveries:view"],
  "customers:view-contact": ["customers:view"],
  "customers:manage": ["customers:view", "customers:view-contact"],
  "payments:view": ["orders:view-prices"],
  "payments:record": ["payments:view"],
  "costs:view": ["orders:view"],
  "costs:record": ["orders:view"],
  "suppliers:manage": ["suppliers:view"],
  "work:record": ["workers:view"],
  "documents:customer-financial": ["payments:view", "customers:view-contact"],
  "options:manage": ["options:add"],
  "invoices:edit": ["orders:edit", "orders:view-prices"],
  "designs:manage": ["orders:view"],
  "inventory:view-costs": ["inventory:view"],
  "inventory:manage": ["inventory:view"],
  "inventory:receive": ["inventory:view", "suppliers:view"],
  "inventory:adjust": ["inventory:view"],
  "inventory:consume": ["inventory:view", "orders:view"],
  "procurement:manage": ["inventory:view", "suppliers:view"],
  "dtf:track": ["orders:view"],
  "customers:view-balances": ["customers:view", "payments:view"],
  "payments:refund": ["payments:record", "customers:view-balances"],
  "treasury:transfer": ["treasury:view"],
  "costs:close": ["costs:view"],
  "budgets:manage": ["expenses:view"],
  "allocations:configure": ["expenses:view", "finance:department-profit"],
  "finance:department-profit": ["orders:view-prices", "costs:view"],
  "periods:close": ["finance:department-profit", "expenses:view", "treasury:view"],
  "finance:export": [],
  "users:delegate": [],
};

/** Owner, or a manager with delegated account management. */
export function canManageAccounts(user: PermissionSubject | null | undefined): boolean {
  return hasPermission(user, "users:manage") || hasPermission(user, "users:delegate");
}

export function isGrantable(key: string): key is GrantablePermission {
  return (STAFF_GRANTABLE as readonly string[]).includes(key);
}

/** Every permission `key` depends on, directly or indirectly. */
export function requiredPermissions(key: GrantablePermission): GrantablePermission[] {
  const out = new Set<GrantablePermission>();
  const visit = (k: GrantablePermission) => {
    for (const dep of PERMISSION_REQUIRES[k] ?? []) {
      if (!out.has(dep)) {
        out.add(dep);
        visit(dep);
      }
    }
  };
  visit(key);
  return [...out];
}

/** Grantable keys of `granted` whose dependencies are all granted too. */
export function effectiveStaffPermissions(granted: readonly string[]): GrantablePermission[] {
  const set = new Set(granted.filter(isGrantable));
  return STAFF_GRANTABLE.filter((k) => set.has(k) && requiredPermissions(k).every((d) => set.has(d)));
}

/** The subject of a permission check: role plus the account's grants. */
export type PermissionSubject = { role: Role; permissions?: readonly string[] | null };

/**
 * PARTNER accounts get NO company-wide permission, whatever is stored on the
 * row (not even the home dashboard): they only reach department items through
 * their department membership (src/server/services/department-access.ts).
 * This is the hard backstop — every general service refuses them.
 */
export function permissionsFor(user: PermissionSubject): readonly Permission[] {
  if (user.role === "OWNER_ADMIN") return PERMISSIONS;
  if (user.role !== "STAFF") return [];
  return [...BASE_PERMISSIONS, ...effectiveStaffPermissions(user.permissions ?? [])];
}

export const ROLE_LABELS: Record<Role, string> = {
  OWNER_ADMIN: "المالك / المدير",
  STAFF: "موظف",
  PARTNER: "شريك",
};

export function isPartner(user: { role: Role } | null | undefined): boolean {
  return user?.role === "PARTNER";
}

/** Where an account lands after sign-in: partners have no company dashboard. */
export function homePathFor(user: { role: Role }): string {
  return isPartner(user) ? "/departments" : "/dashboard";
}

export function isOwner(user: { role: Role } | null | undefined): boolean {
  return user?.role === "OWNER_ADMIN";
}

export function hasPermission(user: PermissionSubject | null | undefined, permission: Permission): boolean {
  if (!user) return false;
  return permissionsFor(user).includes(permission);
}

/** Throws AppError(FORBIDDEN) unless the actor has the permission. For services. */
export function assertPermission(actor: PermissionSubject | null | undefined, permission: Permission): void {
  if (!hasPermission(actor, permission)) throw new AppError("FORBIDDEN");
}
