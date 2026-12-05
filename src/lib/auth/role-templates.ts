import type { Role } from "@/generated/prisma/enums";
import type { GrantablePermission } from "./permissions";

/**
 * Role templates («قوالب الأدوار»): a starting set of company permissions
 * the owner applies to an account in one click, then adjusts. A template is
 * NOT a role: authorization only ever reads the account's own grants
 * (src/lib/auth/permissions.ts) and department memberships
 * (src/server/services/department-access.ts).
 *
 * Deliberately, NO template grants:
 *   - department access (memberships are granted per department, and per
 *     work type, by the owner);
 *   - company-wide money beyond what the job needs (supplier balances,
 *     treasury, financial reports, wages stay owner-only; invoice editing is
 *     granted individually).
 */
export const ROLE_TEMPLATES = ["ADMIN", "MANAGER", "DEPARTMENT_MANAGER", "TECHNICIAN", "PARTNER", "ACCOUNTANT", "SALES"] as const;
export type RoleTemplate = (typeof ROLE_TEMPLATES)[number];

export type RoleTemplateConfig = {
  key: RoleTemplate;
  label: string;
  english: string;
  description: string;
  /** The account role this template is for. */
  role: Role;
  permissions: GrantablePermission[];
};

export const ROLE_TEMPLATE_CONFIG: Record<RoleTemplate, RoleTemplateConfig> = {
  ADMIN: {
    key: "ADMIN",
    label: "مدير النظام",
    english: "Admin",
    description: "حساب المالك/المدير: كل الصلاحيات دايمًا. بيتعمل من «إضافة مدير» بس.",
    role: "OWNER_ADMIN",
    permissions: [],
  },
  MANAGER: {
    key: "MANAGER",
    label: "مدير",
    english: "Manager",
    description: "الأوردرات والإنتاج والتسليم والعملاء والتكاليف. من غير الخزنة والتقارير المالية وأرصدة الموردين، ومن غير أقسام تلقائيًا.",
    role: "STAFF",
    permissions: [
      "orders:view", "orders:view-prices", "orders:create", "orders:edit", "orders:archive",
      "production:view", "production:record", "deliveries:view", "deliveries:record",
      "customers:view", "customers:view-contact", "customers:manage",
      "payments:view", "payments:record",
      "costs:view", "costs:record", "suppliers:view", "suppliers:manage",
      "workers:view", "work:record",
      "options:add", "options:manage", "designs:manage",
      "inventory:view", "inventory:receive", "inventory:consume", "procurement:manage", "dtf:track",
    ],
  },
  DEPARTMENT_MANAGER: {
    key: "DEPARTMENT_MANAGER",
    label: "مدير قسم",
    english: "Department Manager",
    description: "يشوف الأوردرات اللي ظاهرة له ويسجل الإنتاج والتسليم، من غير أسعار. شغل قسمه بيتحدد من «الأقسام».",
    role: "STAFF",
    permissions: ["orders:view", "production:view", "production:record", "deliveries:view", "deliveries:record", "workers:view", "work:record", "inventory:view", "inventory:consume"],
  },
  TECHNICIAN: {
    key: "TECHNICIAN",
    label: "فني",
    english: "Technician",
    description: "مفيش صلاحيات على مستوى الشركة. بيشوف شغله بس من «الأقسام» حسب القسم ونوع الشغل (مثلًا DTF بس)، من غير أسعار.",
    role: "STAFF",
    permissions: [],
  },
  PARTNER: {
    key: "PARTNER",
    label: "شريك",
    english: "Partner",
    description: "جهة خارجية: مالوش أي صلاحية على مستوى الشركة. بيوصل لبنود أقسامه بس، والفلوس حسب مفاتيح القسم.",
    role: "PARTNER",
    permissions: [],
  },
  ACCOUNTANT: {
    key: "ACCOUNTANT",
    label: "محاسب",
    english: "Accountant",
    description: "الأسعار والدفعات والتكاليف والمصاريف والدفع للموردين وملخص الشهر. من غير الخزنة وأرصدة الموردين (للمدير).",
    role: "STAFF",
    permissions: [
      "orders:view", "orders:view-prices",
      "customers:view", "customers:view-contact",
      "payments:view", "payments:record", "documents:customer-financial",
      "costs:view", "costs:record", "expenses:view", "expenses:record",
      "suppliers:view", "payables:pay", "finance:view-summary",
      "inventory:view", "inventory:view-costs", "dtf:track",
    ],
  },
  SALES: {
    key: "SALES",
    label: "مبيعات",
    english: "Sales User",
    description: "يسجل الأوردرات والعملاء ويستلم المقدم، ويضيف اختيارات جديدة. ورق الطباعة محتاج تسجيل المورد والتكلفة مع الأوردر.",
    role: "STAFF",
    permissions: [
      "orders:view", "orders:view-prices", "orders:create", "orders:edit",
      "production:view", "deliveries:view",
      "customers:view", "customers:view-contact", "customers:manage",
      "payments:view", "payments:record",
      "costs:record", "suppliers:view",
      "options:add",
      // Paper orders without enough material open a purchase request.
      "inventory:view", "procurement:manage",
    ],
  },
};

export function isRoleTemplate(value: unknown): value is RoleTemplate {
  return typeof value === "string" && (ROLE_TEMPLATES as readonly string[]).includes(value);
}

/** Templates that can be applied to an account of this role. */
export function templatesForRole(role: Role): RoleTemplateConfig[] {
  return ROLE_TEMPLATES.map((t) => ROLE_TEMPLATE_CONFIG[t]).filter((t) => t.role === role);
}
