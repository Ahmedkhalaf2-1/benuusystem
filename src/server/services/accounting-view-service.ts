import { assertPermission } from "@/lib/auth/permissions";
import type { DbClient } from "@/lib/db/prisma";
import { dateToString, todayDateString } from "@/lib/dates";
import { centsToDecimalString, toCents, type Cents } from "@/lib/money";
import type { MonthPeriod } from "@/lib/period/month";
import type { Actor } from "./actor";
import { laborCostByOrders } from "./labor-service";
import { orderScopeSql } from "./order-access";
import { supplierTotals } from "./supplier-account-service";
import { balanceAt, loadAccounts, loadEntries } from "./treasury-service";

/**
 * «الحسابات» — management view of orders whose costs were CLOSED in a month
 * (cost-closing date, Africa/Cairo calendar). It is a separate view: the
 * official delivery-based recognition elsewhere is unchanged.
 *
 *   gross profit   = sales of those orders − their booked direct costs (incl. labour)
 *   operating exp. = non-capital general expenses DATED in the month
 *   net profit     = gross profit − operating expenses (this view only)
 *   cash collected = customer payments dated in the month (treasury in-flow)
 *   receivables / supplier liabilities / treasury = balances as of today
 * Inventory purchases are stock, never an expense here; consumed material is
 * already inside the order's direct costs — nothing is counted twice.
 */

const pct = (profit: Cents, sales: Cents) => (sales > 0n ? (Number((profit * 10000n) / sales) / 100).toFixed(2) : null);

export type ClosedOrderRow = { id: string; number: number; title: string; customerName: string; orderDate: string; closedOn: string; sales: string; costs: string; grossProfit: string; margin: string | null };

export async function getAccountingView(db: DbClient, actor: Actor, month: MonthPeriod) {
  assertPermission(actor, "finance:reports");
  const scope = orderScopeSql(actor, "o");
  const rows = await db.$queryRaw<{ id: string; number: number; title: string; customer: string; received: Date; closed_on: Date; total: string; costs: string }[]>`
    SELECT o.id, o.number, o.title, c.name AS customer, o.received_date AS received,
           (o.cost_reviewed_at AT TIME ZONE 'Africa/Cairo')::date AS closed_on, o.total_price::text AS total,
           COALESCE((SELECT SUM(k.amount) FROM order_costs k WHERE k.order_id = o.id AND k.voided_at IS NULL AND k.is_draft = false), 0)::text AS costs
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.cost_status = 'CLOSED' AND o.archived_at IS NULL AND o.status <> 'CANCELLED'
      AND (o.cost_reviewed_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN ${month.from}::date AND ${month.to}::date
      AND ${scope}
    ORDER BY closed_on DESC, o.number DESC`;
  const labor = await laborCostByOrders(db, rows.map((r) => r.id));
  let sales = 0n;
  let costs = 0n;
  const orders: ClosedOrderRow[] = rows.map((r) => {
    const s = toCents(r.total);
    const c = toCents(r.costs) + (labor.get(r.id) ?? 0n);
    sales += s;
    costs += c;
    return { id: r.id, number: r.number, title: r.title, customerName: r.customer, orderDate: dateToString(r.received), closedOn: dateToString(r.closed_on), sales: centsToDecimalString(s), costs: centsToDecimalString(c), grossProfit: centsToDecimalString(s - c), margin: pct(s - c, s) };
  });

  const [expenses, collected, receivable, suppliers, accounts] = await Promise.all([
    db.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(e.amount), 0)::text AS total FROM general_expenses e
      LEFT JOIN expense_categories k ON k.id = e.category_option_id
      WHERE e.voided_at IS NULL AND e.expense_date BETWEEN ${month.from}::date AND ${month.to}::date AND COALESCE(k.kind, 'OPERATING') <> 'CAPITAL'`,
    db.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(p.amount), 0)::text AS total FROM order_payments p
      WHERE p.voided_at IS NULL AND p.paid_at BETWEEN ${month.from}::date AND ${month.to}::date AND p.method <> 'CUSTOMER_CREDIT'`,
    db.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(GREATEST(o.total_price - COALESCE(p.paid, 0) + COALESCE(r.resolved, 0), 0)), 0)::text AS total
      FROM orders o
      LEFT JOIN (SELECT order_id, SUM(amount) AS paid FROM order_payments WHERE voided_at IS NULL GROUP BY order_id) p ON p.order_id = o.id
      LEFT JOIN (SELECT order_id, SUM(amount) AS resolved FROM customer_credit_entries WHERE voided_at IS NULL AND kind IN ('FROM_ORDER', 'REFUND') AND order_id IS NOT NULL GROUP BY order_id) r ON r.order_id = o.id
      WHERE o.archived_at IS NULL AND o.status <> 'CANCELLED'`,
    supplierTotals(db),
    loadAccounts(db),
  ]);
  const today = todayDateString();
  const entries = accounts.length > 0 ? await loadEntries(db, accounts, today) : [];
  const treasury = accounts.filter((a) => a.isActive).map((a) => ({ id: a.id, name: a.name, balance: balanceAt(a, entries, today) }));
  const operating = toCents(expenses[0]!.total);
  const gross = sales - costs;
  const supplierDue = [...suppliers.values()].reduce((s, t) => s + (t.balance > 0n ? t.balance : 0n), 0n);
  return {
    month,
    orders,
    summary: {
      sales: centsToDecimalString(sales),
      costs: centsToDecimalString(costs),
      grossProfit: centsToDecimalString(gross),
      grossMargin: pct(gross, sales),
      operatingExpenses: centsToDecimalString(operating),
      netProfit: centsToDecimalString(gross - operating),
      cashCollected: centsToDecimalString(toCents(collected[0]!.total)),
      receivables: centsToDecimalString(toCents(receivable[0]!.total)),
      supplierLiabilities: centsToDecimalString(supplierDue),
      treasury: treasury.map((t) => ({ ...t, balance: t.balance === null ? null : centsToDecimalString(t.balance) })),
      treasuryTotal: centsToDecimalString(treasury.reduce((s, t) => s + (t.balance ?? 0n), 0n)),
    },
  };
}
