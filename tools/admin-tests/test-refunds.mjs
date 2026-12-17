// Partial-refund math. No browser and no Firebase.
// Run: node tools/admin-tests/test-refunds.mjs
import { createRequire } from 'module';
import {
    round2, signedPaymentAmount, orderGrossPaid, orderAmountRefunded, orderNetCollected, orderBalanceDue,
    refundAvailable, refundRejection, orderAfterRefund, paymentsReconcile, revenueCashEntries, sumNetRevenue
} from '../../admin/order-money.js';

const require = createRequire(import.meta.url);
const fn = require('../../functions/payment-math.js');

let pass = 0, fail = 0;
function eq(name, got, want) {
    const ok = typeof want === 'number' ? Math.abs(got - want) <= 0.001 : JSON.stringify(got) === JSON.stringify(want);
    if (ok) pass++;
    else { fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want)); }
}

const full = { total_price: 243.5, amount_paid: 243.5, balance_due: 0, status: 'OPEN' };
const partial = { total_price: 200, amount_paid: 100, balance_due: 100, status: 'OPEN' };
const legacy = { total_price: 80, amount_paid: 50, status: 'OPEN' }; // no amount_refunded, no balance_due

eq('legacy gross', orderGrossPaid(legacy), 50);
eq('legacy refunded reads as 0', orderAmountRefunded(legacy), 0);
eq('legacy net is amount_paid', orderNetCollected(legacy), 50);
eq('legacy balance is total minus paid', orderBalanceDue(legacy), 30);

eq('full pay balance is 0', orderBalanceDue(full), 0);
eq('reject zero', refundRejection(full, 0).length > 0, true);
eq('reject more than collected', refundRejection(full, 243.51).includes('243.50'), true);
eq('allow the whole amount collected', refundRejection(full, 243.5), '');

const afterGoodwill = orderAfterRefund(full, 125);
eq('goodwill keeps gross paid', afterGoodwill.amount_paid, 243.5);
eq('goodwill records refunded', afterGoodwill.amount_refunded, 125);
eq('goodwill net', afterGoodwill.net_collected, 118.5);
eq('goodwill does not recreate a balance', afterGoodwill.balance_due, 0);
eq('goodwill available left', refundAvailable({ ...full, amount_refunded: 125 }), 118.5);
eq('second refund cannot exceed what is left', refundRejection({ ...full, amount_refunded: 125 }, 118.51).includes('118.50'), true);
eq('second refund of the rest is allowed', refundRejection({ ...full, amount_refunded: 125 }, 118.5), '');

const afterPartial = orderAfterRefund(partial, 25);
eq('partial refund keeps the unpaid balance', afterPartial.balance_due, 100);
eq('partial refund net', afterPartial.net_collected, 75);
eq('partial refund does not change amount_paid', afterPartial.amount_paid, 100);

// Returning the whole deposit still does not put that cash back on the bill.
const depositBack = orderAfterRefund(partial, 100);
eq('full cash-back of a deposit leaves the unpaid quote', depositBack.balance_due, 100);
eq('full cash-back net is zero', depositBack.net_collected, 0);

const rows = [
    { amount: 122, kind: 'payment' },
    { amount: 121.5 },
    { amount: 125, kind: 'refund' }
];
eq('dashboard signs a positive refund doc once', signedPaymentAmount(rows[2]), -125);
eq('already-negative refund is not flipped again', signedPaymentAmount({ amount: -125, kind: 'refund' }), -125);
eq('legacy payment stays positive', signedPaymentAmount({ amount: 122 }), 122);
eq('payment rows sum to net', round2(rows.reduce((s, p) => s + signedPaymentAmount(p), 0)), 118.5);

// Cloud Functions use their own copy. Same inputs, same signs.
for (const p of [...rows, { amount: -125, kind: 'refund' }, { amount: 10 }, null]) {
    eq('functions match dashboard for ' + JSON.stringify(p), fn.signedPaymentAmount(p), signedPaymentAmount(p));
}

const signed = rows.map(p => ({ amount: signedPaymentAmount(p), date: 'd' }));
const goodwillOrder = { ...full, amount_refunded: 125 };
eq('chart trusts dated rows when they add up to net', paymentsReconcile(signed, goodwillOrder), true);
eq('chart entries keep the refund on its own date', revenueCashEntries(goodwillOrder, signed, 'order-date').map(e => e.amount), [122, 121.5, -125]);
eq('missing payment rows fall back to net, not gross', revenueCashEntries(goodwillOrder, [], 'order-date'), [{ date: 'order-date', amount: 118.5 }]);
eq('inconsistent rows fall back to net', revenueCashEntries(goodwillOrder, [{ amount: 243.5 }], 'order-date'), [{ date: 'order-date', amount: 118.5 }]);
eq('legacy rows that match amount_paid are unchanged', revenueCashEntries(legacy, [{ amount: 50, date: 'then' }], 'order-date'), [{ date: 'then', amount: 50 }]);
eq('voided order is not revenue', revenueCashEntries({ ...goodwillOrder, status: 'VOIDED' }, signed, 'order-date'), []);

eq('revenue total subtracts refunds and skips voided', sumNetRevenue([
    goodwillOrder,
    { ...partial, amount_refunded: 25 },
    legacy,
    { ...full, status: 'VOIDED', amount_refunded: 0 }
]), round2(118.5 + 75 + 50));

console.log(fail ? `\n${pass} passed, ${fail} failed` : `\n${pass} passed, 0 failed`);
if (fail) process.exit(1);
