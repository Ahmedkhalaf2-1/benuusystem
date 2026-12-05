import type { ServiceType } from "@/lib/orders/services";

/**
 * Default production workflow per service («مراحل الإنتاج»). The migration seeds
 * `workflow_templates` from exactly this list; afterwards the owner edits them in
 * settings. Each order item gets its OWN copy of the stages when it is created,
 * so later template edits never change existing items.
 *
 * beforeProduction: must be completed before production (or, for items with no
 * production step, «جاهز») can be recorded on the item.
 * onlyWithDependents: only for manufactured items whose garments go to decoration.
 * active false: offered in settings as an optional stage (sewing, QC…).
 */
export type DefaultStage = { code: string; label: string; beforeProduction?: boolean; onlyWithDependents?: boolean; active?: boolean };

export const WORKFLOW_DEFAULTS: Record<ServiceType, { name: string; stages: DefaultStage[] }> = {
  GARMENT: {
    name: "تصنيع للغير",
    stages: [
      { code: "FABRIC_PURCHASING", label: "شراء القماش", beforeProduction: true },
      { code: "PATTERN_SELECTION", label: "اختيار الباترون", beforeProduction: true },
      { code: "MEASUREMENTS", label: "المقاسات والتجهيز", beforeProduction: true },
      { code: "CUTTING", label: "القص", beforeProduction: true },
      { code: "TRANSFER", label: "تسليم للطباعة / التطريز", onlyWithDependents: true },
      { code: "SEWING", label: "الخياطة", active: false },
      { code: "FINISHING", label: "التشطيب", active: false },
      { code: "QUALITY", label: "مراجعة الجودة", active: false },
      { code: "FINAL_PREP", label: "التجهيز النهائي", active: false },
    ],
  },
  EMBROIDERY: {
    name: "التطريز",
    stages: [
      { code: "THREAD_PREP", label: "تجهيز الخيط", beforeProduction: true },
      { code: "FILM_PREP", label: "تجهيز الفيلم", beforeProduction: true },
      { code: "WORK_PREP", label: "تجهيز الشغل", beforeProduction: true },
      { code: "PRODUCTION_STARTED", label: "بدء الإنتاج" },
      { code: "PRODUCTION_COMPLETED", label: "انتهاء الإنتاج" },
    ],
  },
  DTF: {
    name: "طباعة DTF",
    stages: [
      { code: "DESIGN_PREP", label: "تجهيز التصميم", beforeProduction: true },
      { code: "FILE_PREP", label: "تجهيز الملف", beforeProduction: true },
      { code: "PAPER_PRINTING", label: "طباعة الورق", beforeProduction: true },
      { code: "CUTTING", label: "القص", beforeProduction: true },
      { code: "HEAT_PRESS_PREP", label: "تجهيز المكبس", beforeProduction: true },
      { code: "PRESSING", label: "الكبس" },
      { code: "PRODUCTION_REGISTRATION", label: "تسجيل الإنتاج" },
    ],
  },
  SILKSCREEN: {
    name: "طباعة سلك سكرين",
    stages: [
      { code: "FILM_PREP", label: "تجهيز الفيلم", beforeProduction: true },
      { code: "INK_TYPE", label: "اختيار نوع الحبر", beforeProduction: true },
      { code: "INK_COLOR", label: "اختيار لون الحبر", beforeProduction: true },
      { code: "SCREEN_PREP", label: "تجهيز الشاشة", beforeProduction: true },
      { code: "PRODUCTION_STARTED", label: "بدء الإنتاج" },
      { code: "PRODUCTION_COMPLETED", label: "انتهاء الإنتاج" },
      { code: "PRODUCTION_REGISTRATION", label: "تسجيل الإنتاج" },
    ],
  },
  VINYL: {
    name: "طباعة فينيل",
    stages: [
      { code: "MATERIAL_PREP", label: "تجهيز / شراء الخامة", beforeProduction: true },
      { code: "VINYL_TYPE", label: "اختيار نوع الفينيل", beforeProduction: true },
      { code: "COLOR", label: "اختيار اللون", beforeProduction: true },
      { code: "DESIGN_PREP", label: "تجهيز التصميم", beforeProduction: true },
      { code: "CUTTING", label: "القص", beforeProduction: true },
      { code: "APPLICATION", label: "التركيب / الكبس" },
      { code: "PRODUCTION_REGISTRATION", label: "تسجيل الإنتاج" },
    ],
  },
  SUBLIMATION: {
    name: "طباعة سبلميشن",
    stages: [
      { code: "DESIGN_PREP", label: "تجهيز التصميم", beforeProduction: true },
      { code: "PAPER_PRINTING", label: "طباعة الورق", beforeProduction: true },
      { code: "PRESSING", label: "الكبس" },
      { code: "PRODUCTION_REGISTRATION", label: "تسجيل الإنتاج" },
    ],
  },
  HEAT_PRESS: {
    name: "كبس للغير",
    stages: [
      { code: "RECEIVE", label: "استلام الطبعات والقطع", beforeProduction: true },
      { code: "PRESSING", label: "الكبس" },
      { code: "PRODUCTION_REGISTRATION", label: "تسجيل الإنتاج" },
    ],
  },
  DTF_PAPER: {
    name: "ورق DTF",
    stages: [
      { code: "MATERIAL_PREP", label: "تجهيز الخامة", beforeProduction: true },
      { code: "FILE_PREP", label: "تجهيز الملف", beforeProduction: true },
      { code: "PRINTING", label: "الطباعة", beforeProduction: true },
      { code: "CONSUMPTION", label: "تسجيل الخامة المستهلكة" },
      { code: "COMPLETED", label: "جاهز للتسليم" },
    ],
  },
  VINYL_PAPER: {
    name: "ورق فينيل",
    stages: [
      { code: "MATERIAL_PREP", label: "تجهيز الخامة", beforeProduction: true },
      { code: "FILE_PREP", label: "تجهيز الملف", beforeProduction: true },
      { code: "PRINTING", label: "القص / الطباعة", beforeProduction: true },
      { code: "CONSUMPTION", label: "تسجيل الخامة المستهلكة" },
      { code: "COMPLETED", label: "جاهز للتسليم" },
    ],
  },
  READY_PRODUCT: {
    name: "منتج جاهز (نقاط البيع)",
    stages: [
      { code: "PREPARE", label: "تجهيز الطلب", beforeProduction: true },
      { code: "PACKED", label: "تغليف وجاهز للتسليم" },
    ],
  },
  RAW_MATERIAL: {
    name: "بيع خامات",
    stages: [
      { code: "PREPARE", label: "تجهيز الكمية", beforeProduction: true },
      { code: "PACKED", label: "جاهز للتسليم" },
    ],
  },
};
