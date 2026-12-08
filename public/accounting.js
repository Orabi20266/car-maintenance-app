(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AccountingCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const PAYMENT_METHODS = ['cash', 'card', 'transfer', 'credit'];
  const DIRECTIONS = ['receivable', 'payable'];

  function round2(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0;
    return Math.round(num * 100) / 100;
  }

  function clampPaid(amount, paid) {
    const total = Math.max(0, round2(amount));
    const paidValue = Math.max(0, round2(paid));
    return Math.min(total, paidValue);
  }

  function normalizeDueDate(value) {
    if (value === undefined || value === null) return null;
    const str = String(value).trim();
    return str ? str : null;
  }

  /**
   * Adds the derived financial fields used by the UI and summaries.
   * status: paid | partial | unpaid | overdue
   */
  function enrichTransaction(t, todayStr) {
    const amount = Math.max(0, round2(t.amount));
    const paidAmount = clampPaid(amount, t.paid_amount);
    const remaining = round2(amount - paidAmount);
    const dueDate = normalizeDueDate(t.due_date);
    const isOverdue = remaining > 0 && Boolean(dueDate) && dueDate < todayStr;
    let status = 'unpaid';
    if (remaining <= 0) status = 'paid';
    else if (isOverdue) status = 'overdue';
    else if (paidAmount > 0) status = 'partial';

    let daysOverdue = 0;
    if (isOverdue) {
      const [y1, m1, d1] = todayStr.split('-').map(Number);
      const [y2, m2, d2] = dueDate.split('-').map(Number);
      daysOverdue = Math.round(
        (Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000
      );
    }

    return {
      ...t,
      direction: DIRECTIONS.includes(t.direction) ? t.direction : 'receivable',
      amount,
      paid_amount: paidAmount,
      remaining,
      status,
      is_overdue: isOverdue,
      days_overdue: daysOverdue,
    };
  }

  /**
   * summary.month is derived from transaction dates (payment dates are not tracked),
   * so it answers: how much was collected against invoices dated this month.
   */
  function summarize(items, todayStr, monthPrefix = '') {
    const summary = {
      receivable_total: 0,
      receivable_count: 0,
      receivable_overdue_total: 0,
      receivable_overdue_count: 0,
      payable_total: 0,
      payable_count: 0,
      payable_overdue_total: 0,
      payable_overdue_count: 0,
      paid_this_month: 0,
      invoiced_this_month: 0,
      net_balance: 0,
      total_count: items.length,
    };

    for (const item of items) {
      const tx = item.status ? item : enrichTransaction(item, todayStr);
      const isReceivable = tx.direction === 'receivable';
      if (tx.remaining > 0) {
        if (isReceivable) {
          summary.receivable_total += tx.remaining;
          summary.receivable_count += 1;
          if (tx.is_overdue) {
            summary.receivable_overdue_total += tx.remaining;
            summary.receivable_overdue_count += 1;
          }
        } else {
          summary.payable_total += tx.remaining;
          summary.payable_count += 1;
          if (tx.is_overdue) {
            summary.payable_overdue_total += tx.remaining;
            summary.payable_overdue_count += 1;
          }
        }
      }

      if (isReceivable && monthPrefix && String(tx.txn_date || '').startsWith(monthPrefix)) {
        summary.paid_this_month += tx.paid_amount;
        summary.invoiced_this_month += tx.amount;
      }
    }

    summary.receivable_total = round2(summary.receivable_total);
    summary.receivable_overdue_total = round2(summary.receivable_overdue_total);
    summary.payable_total = round2(summary.payable_total);
    summary.payable_overdue_total = round2(summary.payable_overdue_total);
    summary.paid_this_month = round2(summary.paid_this_month);
    summary.invoiced_this_month = round2(summary.invoiced_this_month);
    summary.net_balance = round2(summary.receivable_total - summary.payable_total);
    return summary;
  }

  return {
    PAYMENT_METHODS,
    DIRECTIONS,
    round2,
    clampPaid,
    normalizeDueDate,
    enrichTransaction,
    summarize,
  };
});
