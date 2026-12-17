// Signed cash for one payment document. Keep this in step with signedPaymentAmount in admin/order-money.js
// (the weekly report runs in Cloud Functions and cannot import the dashboard module).
// A refund is kind "refund". The dashboard stores its amount negative; a positive amount with that kind
// still subtracts once. Payments with no kind are ordinary payments, including every order from before refunds.

function round2(n) {
    const v = Number(n);
    if (!isFinite(v)) return 0;
    return Math.round(v * 100) / 100;
}

function signedPaymentAmount(p) {
    if (!p) return 0;
    const n = round2(parseFloat(p.amount));
    if (p.kind === "refund") return n > 0 ? -Math.abs(n) : n;
    return n;
}

module.exports = { round2, signedPaymentAmount };
