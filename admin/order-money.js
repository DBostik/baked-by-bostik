// order-money.js
// How an order's money is counted. No Firebase and no DOM: admin.js and the Node tests both use this.
//
// amount_paid       Gross payments received (deposits and later payments). Never reduced by a refund.
// amount_refunded   Cash sent back as a partial refund. Missing on older orders, which means zero.
// net collected     amount_paid - amount_refunded. This is revenue (ledger, analytics, CSV, the weekly report).
// balance_due       total_price - amount_paid. A refund does not increase what the customer still owes.
//
// Worked example: paid in full $243.50, goodwill refund $125. Net collected is $118.50 and balance_due
// stays $0. A partly paid order keeps the unpaid portion of the quote: $100 paid on a $200 order, then
// a $25 refund, still has $100 balance due and $75 net collected.
//
// A refund is a document in orders/{id}/payments with kind 'refund'. The amount is stored negative so a
// sum of payment amounts is net cash. Older payments have no kind and a positive amount; those stay payments.
// Voiding an order (status VOIDED) still removes the whole order from revenue. That is a cancellation,
// not a partial refund.

export const REFUND_METHODS = ['Venmo', 'Cash', 'Check', 'Card/Online', 'Other'];

export function round2(n) {
    const v = Number(n);
    if (!isFinite(v)) return 0;
    return Math.round(v * 100) / 100;
}

// Signed cash effect of one payment document. A refund subtracts once, whether its amount was stored
// negative (what the dashboard writes) or positive with kind 'refund'.
export function signedPaymentAmount(p) {
    if (!p) return 0;
    const n = round2(parseFloat(p.amount));
    if (p.kind === 'refund') return n > 0 ? -Math.abs(n) : n;
    return n;
}

export function orderGrossPaid(order) {
    return round2(parseFloat(order && order.amount_paid) || 0);
}

export function orderAmountRefunded(order) {
    return round2(parseFloat(order && order.amount_refunded) || 0);
}

export function orderNetCollected(order) {
    return round2(orderGrossPaid(order) - orderAmountRefunded(order));
}

export function orderBalanceDue(order) {
    const total = round2(parseFloat(order && order.total_price) || 0);
    return round2(total - orderGrossPaid(order));
}

export function refundAvailable(order) {
    return round2(Math.max(0, orderNetCollected(order)));
}

// Empty string when the amount can be recorded. Otherwise a sentence the form can show.
export function refundRejection(order, amount) {
    const amt = round2(amount);
    if (!(amt > 0)) return 'Enter a refund amount greater than zero.';
    const available = refundAvailable(order);
    if (amt - available > 0.001) {
        return `Refund of $${amt.toFixed(2)} is more than the $${available.toFixed(2)} still collected on this order.`;
    }
    return '';
}

// Fields to write on the order after a refund of `amount` dollars. amount_paid is unchanged.
export function orderAfterRefund(order, amount) {
    const amt = round2(amount);
    const next = { ...order, amount_refunded: round2(orderAmountRefunded(order) + amt) };
    return {
        amount_paid: orderGrossPaid(order),
        amount_refunded: orderAmountRefunded(next),
        balance_due: orderBalanceDue(next),
        net_collected: orderNetCollected(next)
    };
}

// `list` amounts are already signed (see signedPaymentAmount). True when those rows add up to net collected,
// so charts can trust each row's date. Empty or inconsistent rows fall back to one net total.
export function paymentsReconcile(list, order) {
    if (!list || list.length === 0) return false;
    const sum = round2(list.reduce((s, p) => s + (Number(p.amount) || 0), 0));
    return Math.abs(sum - orderNetCollected(order)) <= 0.005;
}

// Dated cash for the monthly chart. Voided orders contribute nothing. When the payment rows (refunds
// included, as negative amounts) add up to net collected, each row keeps its own date. Otherwise the
// net total is placed on the order date so the year still matches the revenue total.
export function revenueCashEntries(order, signedPayments, fallbackDate) {
    if (!order || order.status === 'VOIDED') return [];
    const net = orderNetCollected(order);
    const list = Array.isArray(signedPayments) ? signedPayments : [];
    if (paymentsReconcile(list, order)) {
        return list.map(p => ({ date: p.date || fallbackDate, amount: round2(p.amount) }));
    }
    return [{ date: fallbackDate, amount: net }];
}

export function sumNetRevenue(orders) {
    return round2((orders || []).reduce((sum, order) => {
        if (!order || order.status === 'VOIDED') return sum;
        return sum + orderNetCollected(order);
    }, 0));
}
