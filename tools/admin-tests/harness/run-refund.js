// Records a partial refund against the in-memory Firestore stub and checks the ledger, the
// request payments card, analytics, the CSV, and that voiding an order still removes it from revenue.
// Run: python3 tools/admin-tests/harness/prepare.py && node tools/admin-tests/harness/run-refund.js
const { chromium } = require(resolvePlaywright());
function resolvePlaywright() {
    for (const c of ['playwright', '/tmp/pw/node_modules/playwright', '/home/claude/.npm-global/lib/node_modules/playwright', '/opt/node-tools/node_modules/playwright', '/usr/lib/node_modules/playwright']) {
        try { require.resolve(c); return c; } catch (e) { }
    }
    throw new Error('playwright not found');
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, 'site');
const shotsDir = process.env.REFUND_SHOTS || '/opt/cursor/artifacts';
fs.mkdirSync(shotsDir, { recursive: true });

const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/admin/' || p === '/admin') p = '/admin/index.html';
    const file = path.join(root, p);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('nf'); return; }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(fs.readFileSync(file));
});

const NOW = { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 };
const PAYDATE = new Date();
const NOTE = 'Quality <img src=x onerror="window.__xss=1">';

function fail(msg) { console.error('FAIL', msg); process.exitCode = 1; throw new Error(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }

(async () => {
    await new Promise(r => server.listen(4183, r));
    const browser = await chromium.launch().catch(() => chromium.launch({ executablePath: '/opt/pw-browsers/chromium' }));
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    const dialogs = [];
    page.on('pageerror', e => errors.push('PAGEERROR ' + e.message));
    page.on('console', m => {
        const text = m.text();
        // A too-large refund is a validation alert; admin.js also logs it, same as a failed payment.
        if (m.type() === 'error' && !/Failed to load resource|Error recording refund/.test(text)) errors.push('CONSOLE ' + text.slice(0, 300));
    });
    page.on('dialog', d => { dialogs.push(d.message()); return d.accept(); });
    await page.route(/gstatic|googleapis|jsdelivr|cdnjs|fonts/, r => r.abort());
    await page.goto('http://localhost:4183/admin/');
    await page.waitForSelector('.nav-links a[data-page="ledger"]', { timeout: 15000 });
    await page.waitForTimeout(800);

    await page.evaluate(({ NOW, PAYDATE }) => {
        const set = window.__stubSet;
        const add = window.__stubAddSub;
        set('customers', 'avery@example.com', { name: 'Avery Quinn', email: 'avery@example.com' });
        set('customers', 'blake@example.com', { name: 'Blake Nguyen', email: 'blake@example.com' });
        set('customers', 'casey@example.com', { name: 'Casey Old', email: 'casey@example.com' });
        const req = (id, email, name, cat) => set('requests', id, {
            customer_id: email, status: 'BOOKED', created_at: NOW, updated_at: NOW,
            step1_data: { category: cat, event_date: '2026-12-20', quantity_value: '1' }
        });
        req('r-full', 'avery@example.com', 'Avery Quinn', 'Custom Cake');
        req('r-part', 'blake@example.com', 'Blake Nguyen', 'Cookies');
        req('r-old', 'casey@example.com', 'Casey Old', 'Cupcakes');
        add(['orders', 'o-full', 'payments'], 'pay-1', { amount: 122, date: PAYDATE, method: 'Venmo', note: 'Deposit' });
        add(['orders', 'o-full', 'payments'], 'pay-2', { amount: 121.5, date: PAYDATE, method: 'Venmo', note: 'Final payment' });
        add(['orders', 'o-part', 'payments'], 'pay-3', { amount: 100, date: PAYDATE, method: 'Cash', note: 'Deposit' });
        set('orders', 'o-full', { customer_id: 'avery@example.com', customer_name: 'Avery Quinn', request_id: 'r-full', total_price: 243.5, amount_paid: 243.5, balance_due: 0, status: 'OPEN', created_at: NOW });
        set('orders', 'o-part', { customer_id: 'blake@example.com', customer_name: 'Blake Nguyen', request_id: 'r-part', total_price: 200, amount_paid: 100, balance_due: 100, status: 'OPEN', created_at: NOW });
        set('orders', 'o-old', { customer_id: 'casey@example.com', customer_name: 'Casey Old', request_id: 'r-old', total_price: 40, amount_paid: 40, balance_due: 0, status: 'OPEN', created_at: NOW });
    }, { NOW, PAYDATE });
    await page.waitForTimeout(600);

    const openRequest = async (id) => {
        await page.evaluate(rid => {
            document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
            const card = document.querySelector(`.kanban-card[data-id="${rid}"]`);
            if (!card) throw new Error('no card ' + rid);
            card.scrollIntoView({ block: 'center' });
            card.click();
        }, id);
        await page.waitForSelector('#detail-modal:not(.hidden) #modal-payments-list', { timeout: 5000 });
        await page.waitForTimeout(400);
    };

    await openRequest('r-full');
    const before = await page.textContent('#detail-modal');
    assert(before.includes('Record Refund'), 'Record Refund button missing');
    assert(before.includes('Record Payment'), 'Record Payment button missing');
    assert(before.includes('Void Order') && !before.includes('Void Order / Refund'), 'void button should say Void Order');
    assert(before.includes('$243.50'), 'paid total missing before refund');
    assert(before.includes('Balance due'), 'balance label missing');
    assert(before.includes('$0.00'), 'paid-in-full balance should be $0.00');
    assert(!before.includes('Refunded'), 'refund summary should be hidden before any refund');

    await page.click('#detail-modal button:has-text("Record Refund")');
    await page.waitForSelector('#refund-modal:not(.hidden)');
    const summary = await page.textContent('#refund-summary');
    assert(summary.includes('$243.50') && summary.includes('available to refund $243.50'), 'summary should show $243.50 available, got: ' + summary);
    assert(summary.includes('Balance due stays $0.00'), 'summary should say balance stays $0, got: ' + summary);
    const dateVal = await page.inputValue('#refund-date');
    assert(/^\d{4}-\d{2}-\d{2}$/.test(dateVal), 'refund date should default to a day, got ' + dateVal);
    assert((await page.inputValue('#refund-method')) === 'Venmo', 'refund method should default to Venmo');
    await page.screenshot({ path: path.join(shotsDir, 'refund-modal.png') });

    await page.evaluate(() => document.getElementById('refund-amount').removeAttribute('max'));
    await page.fill('#refund-amount', '300');
    await page.fill('#refund-note', 'Too much');
    dialogs.length = 0;
    await page.click('#refund-form button[type="submit"]');
    await page.waitForTimeout(300);
    assert(dialogs.some(d => d.includes('more than the $243.50 still collected')), 'over-refund should be rejected, dialogs: ' + JSON.stringify(dialogs));
    const untouched = await page.evaluate(() => window.__stubGet('orders', 'o-full'));
    assert(untouched.amount_paid === 243.5 && !untouched.amount_refunded && untouched.status === 'OPEN', 'rejected refund must not change the order: ' + JSON.stringify(untouched));
    assert(untouched.balance_due === 0, 'rejected refund must not change balance_due');

    await page.fill('#refund-amount', '125');
    await page.selectOption('#refund-method', 'Venmo');
    await page.fill('#refund-note', NOTE);
    dialogs.length = 0;
    await page.click('#refund-form button[type="submit"]');
    await page.waitForTimeout(500);
    assert(dialogs.some(d => d.includes('Refund of $125.00 recorded') && d.includes('Net collected is now $118.50') && d.includes('still owes $0.00')), 'success alert missing: ' + JSON.stringify(dialogs));

    const saved = await page.evaluate(() => window.__stubGet('orders', 'o-full'));
    assert(saved.amount_paid === 243.5, 'amount_paid should stay gross 243.50, got ' + saved.amount_paid);
    assert(saved.amount_refunded === 125, 'amount_refunded should be 125, got ' + saved.amount_refunded);
    assert(saved.balance_due === 0, 'balance_due should stay 0, got ' + saved.balance_due);
    assert(saved.status === 'OPEN', 'partial refund must not void the order');
    const pays = await page.evaluate(() => window.__stubSub(['orders', 'o-full', 'payments']));
    const refundPay = pays.find(p => p.kind === 'refund');
    assert(refundPay && refundPay.amount === -125 && refundPay.method === 'Venmo', 'refund payment doc missing: ' + JSON.stringify(pays));
    assert(pays.filter(p => p.kind !== 'refund').length === 2, 'original payments should remain');

    await page.waitForTimeout(400);
    const after = await page.textContent('#detail-modal');
    assert(after.includes('$118.50'), 'net collected should show in the payments card');
    assert(after.includes('$125.00'), 'refunded amount should show');
    assert(after.includes('-$125.00'), 'refund row should show a negative amount');
    assert(after.includes('Refund'), 'refund badge missing');
    assert(after.includes('Quality <img'), 'refund note should be visible as text');
    assert(await page.evaluate(() => document.querySelectorAll('img[src="x"]').length) === 0, 'refund note must not render as HTML');
    assert((await page.evaluate(() => window.__xss || 0)) === 0, 'refund note must not execute');
    const balanceText = await page.textContent('#modal-payments-summary');
    assert(balanceText.includes('Balance due') && balanceText.includes('$0.00'), 'balance due should stay $0.00, got: ' + balanceText);
    assert(balanceText.includes('Paid') && balanceText.includes('$243.50'), 'paid should stay the gross $243.50');
    await page.evaluate(() => document.getElementById('modal-payments-summary')?.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotsDir, 'payments-after-refund.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.querySelector('#detail-modal button') && [...document.querySelectorAll('#detail-modal button')].find(b => b.textContent.includes('Record Refund'))?.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shotsDir, 'refund-footer-mobile.png') });
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.waitForTimeout(200);

    await page.evaluate(() => document.getElementById('detail-modal').classList.add('hidden'));
    await page.click('.nav-links a[data-page="ledger"]');
    await page.waitForTimeout(300);
    const ledger = await page.$$eval('#ledger-table-body tr', rows => rows.map(r => r.innerText.replace(/\s+/g, ' ')));
    const avery = ledger.find(r => r.includes('Avery'));
    const casey = ledger.find(r => r.includes('Casey'));
    assert(avery && avery.includes('$118.50') && avery.includes('$125.00') && /refund/i.test(avery), 'ledger should show net and the refund, got: ' + avery);
    assert(casey && casey.includes('$40.00') && !casey.includes('Refund'), 'an order with no refund should still show just the amount paid, got: ' + casey);
    await page.screenshot({ path: path.join(shotsDir, 'ledger-with-refund.png') });

    await page.evaluate(() => {
        window.__lastDownload = null;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download) window.__lastDownload = this.getAttribute('href');
        };
    });
    await page.click('.nav-links a[data-page="analytics"]');
    await page.waitForTimeout(500);
    const title = await page.textContent('#revenue-chart-title');
    assert(title.includes('$258.50'), 'chart should be net of the refund (118.50 + 100 + 40 = 258.50), got: ' + title);
    const rev = await page.textContent('#revenue-table-body');
    assert(rev.includes('$118.50') && rev.includes('Refunded $125.00'), 'analytics table should show net and the refund, got: ' + rev.replace(/\s+/g, ' ').slice(0, 500));
    assert(rev.includes('Avery') && /Avery[\s\S]*\$0\.00/.test(rev.replace(/\s+/g, ' ')) || rev.includes('$0.00'), 'paid order should not show the refund as still outstanding');
    await page.evaluate(() => document.getElementById('revenue-table-body')?.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shotsDir, 'analytics-revenue-table.png') });
    const averyRow = await page.$$eval('#revenue-table-body tr', rows => rows.map(r => r.innerText.replace(/\s+/g, ' ')).find(t => t.includes('Avery')));
    assert(averyRow && averyRow.includes('$118.50') && averyRow.includes('$0.00'), 'Avery outstanding should be $0.00, got: ' + averyRow);
    const blakeRow = await page.$$eval('#revenue-table-body tr', rows => rows.map(r => r.innerText.replace(/\s+/g, ' ')).find(t => t.includes('Blake')));
    assert(blakeRow && blakeRow.includes('$100.00') && blakeRow.includes('$100.00'), 'Blake collected so far is the $100 deposit and $100 still owed, got: ' + blakeRow);
    await page.screenshot({ path: path.join(shotsDir, 'analytics-net-revenue.png') });

    await page.click('#btn-export-csv');
    await page.waitForTimeout(200);
    const csv = decodeURIComponent(await page.evaluate(() => window.__lastDownload || ''));
    assert(csv.includes('Amount Paid ($),Amount Refunded ($),Net Collected ($)'), 'csv header missing: ' + csv.split('\n')[0]);
    assert(csv.includes('243.50') && csv.includes('125.00') && csv.includes('118.50'), 'csv should list gross, refund, and net: ' + csv);
    assert(csv.includes('40.00') && csv.includes('0.00'), 'legacy order csv row should have a zero refund');
    const stat = await page.textContent('#count-revenue');
    assert(stat.includes('259') || stat.includes('258'), 'revenue stat should reflect net cash, got ' + stat);

    await openRequest('r-part');
    await page.click('#detail-modal button:has-text("Record Refund")');
    await page.waitForSelector('#refund-modal:not(.hidden)');
    const partSummary = await page.textContent('#refund-summary');
    assert(partSummary.includes('Balance due stays $100.00'), 'partially paid order should keep its $100 balance, got: ' + partSummary);
    await page.fill('#refund-note', 'Goodwill on the deposit');
    await page.fill('#refund-amount', '25');
    dialogs.length = 0;
    await page.click('#refund-form button[type="submit"]');
    await page.waitForTimeout(400);
    assert(dialogs.some(d => d.includes('Net collected is now $75.00') && d.includes('still owes $100.00')), 'partial refund alert wrong: ' + JSON.stringify(dialogs));
    const part = await page.evaluate(() => window.__stubGet('orders', 'o-part'));
    assert(part.amount_paid === 100 && part.amount_refunded === 25 && part.balance_due === 100 && part.status === 'OPEN', 'partial order totals wrong: ' + JSON.stringify(part));
    const partCard = await page.textContent('#modal-payments-summary');
    assert(partCard.includes('$75.00') && partCard.includes('$100.00') && partCard.includes('$25.00'), 'partial card should show net $75, refund $25, balance $100, got: ' + partCard.replace(/\s+/g, ' '));

    await page.evaluate(() => document.getElementById('detail-modal').classList.add('hidden'));
    await page.waitForTimeout(200);
    const titleAfterPart = await page.textContent('#revenue-chart-title');
    assert(titleAfterPart.includes('$233.50'), 'chart should drop by the $25 refund (258.50 - 25 = 233.50), got: ' + titleAfterPart);

    await openRequest('r-old');
    dialogs.length = 0;
    await page.click('#detail-modal button:has-text("Void Order")');
    await page.waitForTimeout(400);
    assert(dialogs.some(d => d.includes('whole order will be cancelled') && d.includes('Record Refund')), 'void confirm should explain it is not a partial refund: ' + JSON.stringify(dialogs));
    assert(dialogs.some(d => d.includes('voided')), 'void should complete');
    const voided = await page.evaluate(() => window.__stubGet('orders', 'o-old'));
    assert(voided.status === 'VOIDED', 'void should set status VOIDED');
    const afterVoid = await page.textContent('#detail-modal');
    assert(!afterVoid.includes('Record Refund'), 'voided order should not offer another refund');
    await page.waitForTimeout(300);
    const titleAfterVoid = await page.textContent('#revenue-chart-title');
    assert(titleAfterVoid.includes('$193.50'), 'voiding should remove the $40 order (233.50 - 40 = 193.50), got: ' + titleAfterVoid);

    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    console.log('refund harness passed');
    console.log(JSON.stringify({ dialogs, chart: titleAfterVoid, errors }, null, 2));
    await browser.close();
    server.close();
})().catch(e => { console.error(e); process.exit(1); });
