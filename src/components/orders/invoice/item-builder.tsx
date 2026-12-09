"use client";

import { Check, Factory, Layers, Printer, ScrollText, Store, type LucideIcon } from "lucide-react";
import { Field, Textarea } from "@/components/forms/field";
import { SupplierPicker } from "@/components/finance/supplier-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatMoney } from "@/lib/money";
import { parseWholeNumber } from "@/lib/numbers";
import type { OptionCategory, OptionView } from "@/lib/options/categories";
import { DEPARTMENT_KIND_LABELS, DEPARTMENT_KINDS, SERVICE_CONFIG, servicesOf, type DepartmentKind, type ServiceType } from "@/lib/orders/services";
import { SALE_UNIT_LABELS, isFractionalUnit } from "@/lib/orders/work-kinds";
import { OPTION_CATEGORY_CONFIG } from "@/lib/options/categories";
import { cn } from "@/lib/utils";
import { chip, MoneyInput } from "../order-form-parts";
import { SizeGrid } from "../size-grid";
import { itemLinePreview, newItemDraft, type ItemDraft } from "./draft";
import { DesignPicker, type PickedDesign } from "./design-picker";
import { OptionField } from "./option-field";
import { QuickProduct } from "./quick-product";
import type { ProductOption } from "@/server/services/product-preset-service";
import { MoneyText } from "@/components/ds/money-text";

const DEPARTMENT_ICONS: Record<DepartmentKind, LucideIcon> = { EMBROIDERY: Layers, PRINTING: Printer, PAPER_PRINTING: ScrollText, MANUFACTURING: Factory, POINT_OF_SALE: Store };

export type BuilderContext = {
  options: OptionView[];
  products: ProductOption[];
  /** Manufacturing items of this order (decoration items may work on their garments), by stable reference. */
  garmentItems: { ref: string; position: number; label: string }[];
  /** Operational departments that exist and are active. */
  activeKinds: DepartmentKind[];
  canAddOptions: boolean;
  canAddProducts: boolean;
  onProductCreated: (product: ProductOption) => void;
  customerId?: string;
  designs: Record<string, PickedDesign>;
  onDesigns: (designs: PickedDesign[]) => void;
  onOptionCreated: (option: OptionView) => void;
};

/**
 * Progressive form of ONE invoice item: department → service → only the
 * questions that service needs → quantity (sizes) → placements → designs →
 * price. Saving returns the item to the order without losing the others.
 */
export function ItemBuilder({
  item,
  index,
  errors,
  ctx,
  existing,
  onChange,
  onSave,
  onCancel,
}: {
  item: ItemDraft;
  index: number;
  /** Server / local errors of this item, keyed by field ("spec.pass", "quantity"…). */
  errors: Record<string, string>;
  ctx: BuilderContext;
  /** Existing item (edit): department / service can still change, paper cost is kept in «التكاليف». */
  existing: boolean;
  onChange: (next: ItemDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const cfg = item.serviceType ? SERVICE_CONFIG[item.serviceType] : null;
  const set = (patch: Partial<ItemDraft>) => onChange({ ...item, ...patch });
  const id = (f: string) => `item-${item.key}-${f}`;
  const err = (f: string) => errors[f];
  const sizeLabels = ctx.options.filter((o) => o.category === "SIZE" && o.isActive).map((o) => o.labelAr);

  function chooseDepartment(kind: DepartmentKind) {
    if (kind === item.departmentKind) return;
    const services = servicesOf(kind);
    // A different department restarts the item's configuration (nothing else is lost).
    onChange(newItemDraft({ key: item.key, id: item.id, departmentKind: kind, ...(services.length === 1 ? serviceDefaults(services[0]!.key) : {}) }));
  }
  function serviceDefaults(service: ServiceType): Partial<ItemDraft> {
    return { serviceType: service, unit: SERVICE_CONFIG[service].units[0]!, spec: {}, placements: [], sizesOn: false, sizes: [] };
  }
  function chooseService(service: ServiceType) {
    if (service === item.serviceType) return;
    onChange({ ...item, ...serviceDefaults(service), designIds: SERVICE_CONFIG[service].designs ? item.designIds : [] });
  }

  const line = itemLinePreview(item);
  const qty = parseWholeNumber(item.quantity);
  const unitLabel = SALE_UNIT_LABELS[item.unit] ?? "قطعة";
  const measured = cfg?.pricing === "MEASURED" && isFractionalUnit(item.unit);

  return (
    <section aria-label={`البند ${index + 1}`} className="space-y-5 rounded-2xl border-2 border-violet/40 bg-surface p-4 sm:p-5">
      <h3 className="font-display text-lg font-semibold">{existing ? `تعديل البند ${index + 1}` : `بند ${index + 1}`}</h3>

      {/* 1. Department */}
      <fieldset data-error={err("serviceType") ? "true" : undefined}>
        <legend className="mb-2 text-sm font-semibold">القسم</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="القسم">
          {DEPARTMENT_KINDS.filter((k) => ctx.activeKinds.includes(k) || item.departmentKind === k).map((k) => {
            const Icon = DEPARTMENT_ICONS[k];
            const on = item.departmentKind === k;
            return (
              <button key={k} type="button" role="radio" aria-checked={on} onClick={() => chooseDepartment(k)} className={cn(chip(on), "min-h-14 justify-start px-3 text-start")}>
                <Icon className="size-5 shrink-0" aria-hidden="true" />
                {DEPARTMENT_KIND_LABELS[k].ar}
              </button>
            );
          })}
        </div>
      </fieldset>

      {/* 2. Service (when the department has several) */}
      {item.departmentKind && servicesOf(item.departmentKind).length > 1 && (
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">نوع الخدمة</legend>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="نوع الخدمة">
            {servicesOf(item.departmentKind).map((s) => (
              <button key={s.key} type="button" role="radio" aria-checked={item.serviceType === s.key} onClick={() => chooseService(s.key)} className={chip(item.serviceType === s.key)}>
                {item.serviceType === s.key && <Check className="size-4" aria-hidden="true" />}
                {s.label}
              </button>
            ))}
          </div>
          {err("serviceType") && <p className="mt-1 text-sm text-destructive">{err("serviceType")}</p>}
        </fieldset>
      )}

      {cfg && (
        <>
          {/* Point of sale: the product record */}
          {cfg.productRef && (
            <Field label="المنتج" htmlFor={id("product")} error={err("productPresetId") ?? err("saleUnit")} hint="من المخزن. «من المخزون» لازم يكون متاح؛ «حسب الطلب» بيتسجل احتياج للشراء. الخصم من المخزن وقت التسليم.">
              <select
                id={id("product")}
                value={item.productPresetId}
                onChange={(e) => {
                  const p = ctx.products.find((x) => x.id === e.target.value);
                  set({ productPresetId: e.target.value, name: item.name || (p?.name ?? ""), ...(p ? { unit: p.unit, sizesOn: p.sizes.length > 0, sizes: p.sizes.length > 0 ? item.sizes.filter((s) => p.sizes.includes(s.label)) : [] } : {}) });
                }}
                aria-invalid={err("productPresetId") ? true : undefined}
                className="h-12 w-full rounded-xl border border-input bg-surface px-3 text-base"
              >
                <option value="">اختار المنتج</option>
                {ctx.products
                  .filter((p) => !p.materialKind || item.serviceType === "RAW_MATERIAL")
                  .filter((p) => (item.serviceType === "RAW_MATERIAL" ? p.classification === "RAW_MATERIAL" : p.classification !== "RAW_MATERIAL"))
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — {p.availability === "STOCK" ? `متاح ${Object.values(p.available).reduce((s, v) => s + Number(v), 0)}` : "حسب الطلب"}
                    </option>
                  ))}
              </select>
              {ctx.canAddProducts && (
                <QuickProduct
                  raw={item.serviceType === "RAW_MATERIAL"}
                  units={cfg.units}
                  sizes={ctx.options.filter((o) => o.category === "SIZE" && o.isActive).map((o) => o.labelAr)}
                  onCreated={(p) => {
                    ctx.onProductCreated(p);
                    set({ productPresetId: p.id, name: item.name || p.name, unit: p.unit, sizesOn: p.sizes.length > 0, sizes: [] });
                  }}
                />
              )}
            </Field>
          )}
          {cfg.materialName && (
            <Field label="اسم الخامة" htmlFor={id("name")} error={err("name")}>
              <Input id={id("name")} value={item.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} aria-invalid={err("name") ? true : undefined} />
            </Field>
          )}

          {/* 3. The service's own questions, one step at a time: a question
              shows once every required question before it is answered (§3.2). */}
          {cfg.fields.slice(0, nextQuestion(cfg.fields, item.spec) + 1).map((f) => {
            const path = `spec.${f.key}`;
            if (f.type === "option" || f.type === "options") {
              const raw = item.spec[f.key];
              const value = Array.isArray(raw) ? raw : raw ? [raw] : [];
              const parentCategory = OPTION_CATEGORY_CONFIG[f.category].parentCategory;
              const parentField = parentCategory ? cfg.fields.find((x) => (x.type === "option" || x.type === "options") && x.category === parentCategory) : undefined;
              const parentRaw = parentField ? item.spec[parentField.key] : undefined;
              const parentIds = Array.isArray(parentRaw) ? parentRaw : parentRaw ? [parentRaw] : [];
              return (
                <OptionField
                  key={f.key}
                  id={id(f.key)}
                  label={f.label}
                  category={f.category}
                  options={ctx.options}
                  value={value}
                  multiple={f.type === "options"}
                  required={f.required}
                  error={err(path)}
                  parentIds={parentIds}
                  canAdd={ctx.canAddOptions}
                  onCreated={ctx.onOptionCreated}
                  onChange={(ids) => set({ spec: { ...item.spec, [f.key]: f.type === "options" ? ids : (ids[0] ?? "") } })}
                />
              );
            }
            const v = typeof item.spec[f.key] === "string" ? (item.spec[f.key] as string) : "";
            return f.type === "number" ? (
              <Field key={f.key} label={f.label} htmlFor={id(f.key)} error={err(path)} optional={!f.required}>
                <Input id={id(f.key)} inputMode="numeric" dir="ltr" value={v} onChange={(e) => set({ spec: { ...item.spec, [f.key]: e.target.value } })} className="max-w-40 text-left" aria-invalid={err(path) ? true : undefined} />
              </Field>
            ) : (
              <Field key={f.key} label={f.label} htmlFor={id(f.key)} error={err(path)} optional={!f.required}>
                <Input id={id(f.key)} value={v} maxLength={f.max} onChange={(e) => set({ spec: { ...item.spec, [f.key]: e.target.value } })} aria-invalid={err(path) ? true : undefined} />
              </Field>
            );
          })}

          {/* 4. Quantity & unit */}
          <div className="grid grid-cols-2 gap-3">
            {cfg.pricing === "LINEAR_METER" ? (
              <>
                <Field label="طول الفايل (متر)" htmlFor={id("len")} error={err("fileLengthM")}>
                  <Input id={id("len")} inputMode="decimal" dir="ltr" value={item.fileLengthM} onChange={(e) => set({ fileLengthM: e.target.value })} placeholder="0.5" className="text-left" aria-invalid={err("fileLengthM") ? true : undefined} />
                </Field>
                <Field label="عدد الكوبيهات" htmlFor={id("qty")} error={err("quantity")}>
                  <Input id={id("qty")} inputMode="numeric" dir="ltr" value={item.quantity} onChange={(e) => set({ quantity: e.target.value })} className="text-left" aria-invalid={err("quantity") ? true : undefined} />
                </Field>
              </>
            ) : (
              <>
                <Field label="الكمية" htmlFor={id("qty")} error={err("quantity")}>
                  <Input id={id("qty")} inputMode={measured ? "decimal" : "numeric"} dir="ltr" value={item.quantity} onChange={(e) => set({ quantity: e.target.value })} className="text-left" aria-invalid={err("quantity") ? true : undefined} />
                </Field>
                <Field label="الوحدة" htmlFor={id("unit")} error={err("saleUnit")}>
                  <select id={id("unit")} value={item.unit} onChange={(e) => set({ unit: e.target.value })} disabled={cfg.units.length === 1} className="h-12 w-full rounded-xl border border-input bg-surface px-3 text-base disabled:bg-muted">
                    {cfg.units.map((u) => (
                      <option key={u} value={u}>
                        {SALE_UNIT_LABELS[u] ?? u}
                      </option>
                    ))}
                  </select>
                </Field>
              </>
            )}
          </div>
          {cfg.pricing === "LINEAR_METER" && <p className="-mt-3 text-xs text-muted-foreground">الحساب: طول الفايل × عدد الكوبيهات × سعر المتر الطولي (نفس قاعدة الورق القديمة).</p>}

          {/* Sizes (optional) */}
          {cfg.sizes && (
            <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm font-semibold">
                <input type="checkbox" className="size-5" checked={item.sizesOn} onChange={(e) => set({ sizesOn: e.target.checked })} />
                توزيع على مقاسات
              </label>
              {item.sizesOn && (
                <SizeGrid
                  sizes={item.sizes}
                  target={qty}
                  unitLabel={unitLabel}
                  error={err("sizes")}
                  idPrefix={id("sizes")}
                  presets={(() => {
                    const product = ctx.products.find((p) => p.id === item.productPresetId);
                    return product && product.sizes.length > 0 ? product.sizes : sizeLabels.length ? sizeLabels : undefined;
                  })()}
                  onChange={(sizes) => set({ sizes })}
                />
              )}
            </div>
          )}

          {/* Placements (garment decoration only) */}
          {cfg.placements && (
            <fieldset className="space-y-2" data-error={err("placements") ? "true" : undefined}>
              <legend className="mb-1 text-sm font-semibold">
                أماكن الشغل <span className="text-xs font-normal text-muted-foreground">— ممكن أكتر من مكان؛ العدد فاضي = كل القطع</span>
              </legend>
              <OptionField
                id={id("placements")}
                label="المكان"
                category="PLACEMENT"
                options={ctx.options}
                value={item.placements.map((p) => p.optionId)}
                multiple
                required={false}
                canAdd={ctx.canAddOptions}
                onCreated={ctx.onOptionCreated}
                onChange={(ids) => set({ placements: ids.map((optionId) => item.placements.find((p) => p.optionId === optionId) ?? { optionId, quantity: "" }) })}
              />
              {item.placements.length > 0 && (
                <ul className="space-y-2">
                  {item.placements.map((p, i) => {
                    const o = ctx.options.find((x) => x.id === p.optionId);
                    return (
                      <li key={p.optionId} className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm">{o?.labelAr ?? "مكان"}</span>
                        <Input
                          inputMode="numeric"
                          dir="ltr"
                          value={p.quantity}
                          onChange={(e) => set({ placements: item.placements.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)) })}
                          placeholder={qty ? String(qty) : "كل القطع"}
                          aria-label={`عدد القطع في ${o?.labelAr ?? "المكان"}`}
                          aria-invalid={err(`placements.${i}.quantity`) ? true : undefined}
                          className="h-11 w-28 text-left"
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
              {(err("placements") || Object.entries(errors).find(([k]) => k.startsWith("placements."))?.[1]) && (
                <p className="text-sm text-destructive" role="alert">
                  {err("placements") ?? Object.entries(errors).find(([k]) => k.startsWith("placements."))?.[1]}
                </p>
              )}
            </fieldset>
          )}

          {/* Designs & images */}
          {cfg.designs && (
            <DesignPicker label="التصميمات والصور" value={item.designIds} known={ctx.designs} onKnown={ctx.onDesigns} onChange={(designIds) => set({ designIds })} customerId={ctx.customerId} error={err("designAssetIds")} />
          )}

          {/* Paper printing: the material in stock; a shortfall is bought from a supplier */}
          {cfg.material && (() => {
            const materials = ctx.products.filter((p) => p.materialKind === cfg.material);
            const chosen = materials.find((p) => p.id === item.paper.productId);
            const avail = chosen ? Number(chosen.available[""] ?? "0") : 0;
            const meters = (Number(item.fileLengthM) || 0) * (Number(item.quantity) || 0);
            const short = chosen ? Math.max(0, meters - avail) : 0;
            return (
              <div className="space-y-3 rounded-2xl bg-well p-3" data-error={err("paperMaterial.productId") || err("paperMaterial.supplier") ? "true" : undefined}>
                <Field label="خامة الورق من المخزن" htmlFor={id("material")} error={err("paperMaterial.productId")}>
                  <select id={id("material")} value={item.paper.productId} onChange={(e) => set({ paper: { ...item.paper, productId: e.target.value } })} className="h-12 w-full rounded-xl border border-input bg-surface px-3 text-base" aria-invalid={err("paperMaterial.productId") ? true : undefined}>
                    <option value="">اختار الخامة</option>
                    {materials.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} — متاح {p.available[""] ?? "0"} متر
                      </option>
                    ))}
                  </select>
                </Field>
                {materials.length === 0 && (
                  <p className="text-sm text-destructive">
                    مفيش خامة {cfg.label} في المخزن. {ctx.canAddProducts ? "ضيفها من هنا" : "ضيفها من «المخزن»"} — وفي المخزن لازم «خامة ورق طباعة» تبقى «{cfg.material === "DTF_PAPER" ? "ورق DTF" : "فينيل"}» والوحدة بالمتر، حتى لو «حسب الطلب».
                  </p>
                )}
                {ctx.canAddProducts && (
                  <QuickProduct
                    raw
                    units={["LINEAR_METER"]}
                    sizes={[]}
                    materialKind={cfg.material}
                    label={`خامة ${cfg.label} جديدة`}
                    onCreated={(p) => {
                      ctx.onProductCreated(p);
                      set({ paper: { ...item.paper, productId: p.id } });
                    }}
                  />
                )}
                {chosen && meters > 0 && (
                  <p className="text-sm">
                    المطلوب <b className="tabular">{meters.toFixed(3).replace(/\.?0+$/, "")}</b> متر · المتاح <b className="tabular">{avail}</b>
                    {short > 0 ? <span className="font-semibold text-warning-ink"> · ناقص {short.toFixed(3).replace(/\.?0+$/, "")} متر هيتعمل لها طلب شراء</span> : <span className="text-success-ink"> · هيتحجز من المخزن</span>}
                  </p>
                )}
                {(short > 0 || item.paper.supplier) && !existing && (
                  <>
                    <SupplierPicker value={item.paper.supplier} onChange={(supplier) => set({ paper: { ...item.paper, supplier } })} error={err("paperMaterial.supplier") ?? err("paperMaterial.supplier.id")} />
                    <Field label="سعر المتر من المورد" htmlFor={id("cost")} error={err("paperMaterial.unitCost")}>
                      <MoneyInput id={id("cost")} value={item.paper.unitCost} onChange={(unitCost) => set({ paper: { ...item.paper, unitCost } })} invalid={Boolean(err("paperMaterial.unitCost"))} />
                    </Field>
                    <p className="text-xs text-muted-foreground">بيتعمل «طلب شراء» — مش مديونية على المورد غير لما الخامة تتستلم في المخزن.</p>
                  </>
                )}
              </div>
            );
          })()}

          {/* Decoration on manufactured garments of this order (explicit, never guessed) */}
          {cfg.placements && (ctx.garmentItems.length > 0 || item.appliesTo) && (
            <Field
              label="الشغل على قطع"
              htmlFor={id("applies")}
              error={err("appliesTo") ?? (item.appliesToMissing ? "بند التصنيع اللي كان مربوط اتشال — اختار بند تاني أو «قطع العميل»" : undefined)}
              hint="بند تصنيع من نفس الأوردر — القسم يشتغل على القطع اللي توصله منه بس"
            >
              <select
                id={id("applies")}
                value={ctx.garmentItems.some((g) => g.ref === item.appliesTo) ? item.appliesTo : item.appliesTo ? "__missing__" : ""}
                onChange={(e) => set({ appliesTo: e.target.value === "__missing__" ? item.appliesTo : e.target.value, appliesToMissing: e.target.value === "__missing__" })}
                aria-invalid={item.appliesToMissing || err("appliesTo") ? true : undefined}
                className="h-12 w-full rounded-xl border border-input bg-surface px-3 text-base"
              >
                <option value="">قطع العميل / مستقلة</option>
                {item.appliesTo && !ctx.garmentItems.some((g) => g.ref === item.appliesTo) && <option value="__missing__">بند اتشال — اختار تاني</option>}
                {ctx.garmentItems.map((g) => (
                  <option key={g.ref} value={g.ref}>
                    البند {g.position}: {g.label}
                  </option>
                ))}
              </select>
            </Field>
          )}

          {/* 5. Price */}
          <div className="grid grid-cols-2 items-end gap-3">
            <Field label={cfg.pricing === "LINEAR_METER" ? "سعر المتر الطولي" : `سعر ال${unitLabel}`} htmlFor={id("price")} error={err("unitPrice")}>
              <MoneyInput id={id("price")} value={item.unitPrice} onChange={(unitPrice) => set({ unitPrice })} invalid={Boolean(err("unitPrice"))} />
            </Field>
            <div className="rounded-xl bg-well px-3 py-2.5">
              <p className="text-xs text-graphite">إجمالي البند</p>
              <p className="tabular font-display text-lg font-semibold"><MoneyText>{line === null ? "—" : formatMoney(line)}</MoneyText></p>
            </div>
          </div>

          {!cfg.materialName && (
            <Field label="اسم البند" htmlFor={id("name")} optional hint={`لو فاضي: «${cfg.label}»`}>
              <Input id={id("name")} value={item.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
            </Field>
          )}
          <Field label="ملاحظات ومواصفات إضافية" htmlFor={id("notes")} optional>
            <Textarea id={id("notes")} value={item.notes} maxLength={500} onChange={(e) => set({ notes: e.target.value })} className="min-h-16" />
          </Field>
        </>
      )}

      <div className="flex flex-wrap gap-2 border-t border-line pt-4">
        <Button type="button" onClick={onSave} disabled={!cfg} className="min-w-36">
          <Check className="size-5" aria-hidden="true" />
          حفظ البند
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          إلغاء
        </Button>
      </div>
    </section>
  );
}

/**
 * Index of the last question to show: the first required question still
 * unanswered (all answered: the last one). A shown question whose choices
 * depend on a later parent question (thread colour → thread type) also shows
 * that parent, so the form can never lock itself.
 */
function nextQuestion(fields: { key: string; required: boolean; type: string; category?: string }[], spec: Record<string, unknown>): number {
  const i = fields.findIndex((f) => {
    const v = spec[f.key];
    return f.required && !(Array.isArray(v) ? v.length > 0 : typeof v === "string" ? v.trim() !== "" : v != null);
  });
  let last = i === -1 ? fields.length - 1 : i;
  for (const f of fields.slice(0, last + 1)) {
    const parent = f.category ? OPTION_CATEGORY_CONFIG[f.category as OptionCategory]?.parentCategory : undefined;
    const p = parent ? fields.findIndex((x) => x.category === parent) : -1;
    if (p > last) last = p;
  }
  return last;
}
