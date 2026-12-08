/** One department item's place in production, from valid records only. */
export type ItemWorkStatus = "NOT_STARTED" | "IN_PRODUCTION" | "READY" | "DELIVERED" | "CANCELLED";

export const WORK_STATUS_LABELS: Record<ItemWorkStatus, string> = {
  NOT_STARTED: "لسه مبدأش",
  IN_PRODUCTION: "شغال",
  READY: "جاهز",
  DELIVERED: "اتسلم",
  CANCELLED: "ملغي",
};

/** Department access switches, as shown to the owner. */
export const MEMBERSHIP_FLAGS = [
  { key: "canViewWork", label: "يشوف شغل القسم", hint: "البنود والإنتاج والداشبورد. لو اتقفل: مالوش دخول على القسم خالص." },
  { key: "canRecordProduction", label: "يسجّل إنتاج وجاهز", hint: "على بنود القسم بس — مش تسليم للعميل ولا أسعار." },
  { key: "canViewMoney", label: "يشوف قيمة شغل القسم", hint: "الكمية × سعر القطعة لبنود القسم بس — مش إجمالي الأوردر ولا مدفوعات العميل." },
  { key: "canViewCollections", label: "يشوف التحصيل الموزّع على القسم", hint: "نصيب القسم المحسوب بالنسبة من دفعات العميل، والمتبقي. محتاج «قيمة الشغل» كمان. مش فلوس اتدفعت للشريك." },
  { key: "canViewSettlements", label: "يشوف حساب التسوية بتاعه", hint: "الشغل اللي ليه عندنا في القسم ده، واتدفع له كام، والباقي — حسابه هو بس." },
  // Phase 3 — independent per-department permissions (nothing is implied by another switch).
  { key: "canViewOrderDetails", label: "يفتح تفاصيل الأوردر", hint: "صفحة الأوردر ببنود القسم. من غيرها يشوف القايمة بس." },
  { key: "canRecordDelivery", label: "يسجّل تسليم", hint: "تسليم بنود القسم للعميل (من صفحة الأوردر في القسم)." },
  { key: "canViewCosts", label: "يشوف تكاليف القسم", hint: "التكاليف المباشرة لبنود القسم. محتاج «قيمة الشغل»." },
  { key: "canViewAccounting", label: "يشوف حسابات القسم", hint: "المفوتر − التكاليف المباشرة للقسم. محتاج «قيمة الشغل»." },
  { key: "canViewPurchases", label: "يشوف مشتريات القسم", hint: "عدد المشتريات (وقيمتها لو معاه «قيمة الشغل»)." },
  { key: "canViewExpenses", label: "يشوف مصاريف القسم", hint: "المصاريف المسجلة على القسم. محتاج «قيمة الشغل»." },
  { key: "canViewInventory", label: "يشوف مخزن القسم", hint: "رصيد منتجات القسم (المسجل والمحجوز والمتاح) — من غير تكاليف ولا تعديل." },
] as const;
