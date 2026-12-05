import { Inline, inputClass } from "@/components/inventory/action-form";
import { todayDateString } from "@/lib/dates";
import { PAYMENT_METHOD_LABELS, PAYMENT_METHODS } from "@/lib/orders/labels";

/** Date, method, treasury account and transaction reference of a money movement (server-rendered fields). */
export function MoneyMoveFields({ accounts, dateName = "paidAt", dateLabel = "التاريخ", showReference = true }: { accounts: { id: string; name: string }[]; dateName?: string; dateLabel?: string; showReference?: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Inline label={dateLabel}>
        <input type="date" name={dateName} defaultValue={todayDateString()} max={todayDateString()} className={inputClass} required />
      </Inline>
      <Inline label="طريقة الدفع">
        <select name="method" className={inputClass} defaultValue="CASH">
          {PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {PAYMENT_METHOD_LABELS[m]}
            </option>
          ))}
        </select>
      </Inline>
      {accounts.length > 0 && (
        <Inline label="الحساب (الخزنة)" hint="الفلوس دخلت / خرجت من أنهي حساب">
          <select name="accountId" className={inputClass}>
            <option value="">اختار الحساب</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </Inline>
      )}
      {showReference && (
        <Inline label="رقم العملية (اختياري)" hint="رقم التحويل / InstaPay / فودافون كاش">
          <input name="reference" maxLength={80} dir="ltr" className={`${inputClass} text-left`} />
        </Inline>
      )}
    </div>
  );
}
