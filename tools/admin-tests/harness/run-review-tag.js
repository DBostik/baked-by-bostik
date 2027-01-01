// Toggles the REVIEW tag on a customer against the in-memory Firestore stub, then checks that
// the tag persists on the customer record and the REVIEW badge appears on that customer's request
// (board card, list row, and request detail). Also checks that removing the tag hides the badge,
// and that a customer with no tags field is treated as untagged.
// Run: python3 tools/admin-tests/harness/prepare.py && node tools/admin-tests/harness/run-review-tag.js
const { chromium } = require(resolvePlaywright());
function resolvePlaywright() {
    for (const c of ['playwright', '/tmp/pw/node_modules/playwright', '/home/claude/.npm-global/lib/node_modules/playwright', '/opt/node-tools/node_modules/playwright', '/usr/lib/node_modules/playwright', '/home/ubuntu/.npm/_npx/e41f203b7505f1fb/node_modules/playwright']) {
        try { require.resolve(c); return c; } catch (e) { }
    }
    throw new Error('playwright not found');
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, 'site');
const shotsDir = process.env.REVIEW_SHOTS || '/opt/cursor/artifacts';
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
const REVIEWER = 'sam.reviewer@example.com';
const OTHER = 'pat.other@example.com';
const REQ = '01012027-4242';
const OTHER_REQ = '01012027-1111';

function fail(msg) { console.error('FAIL', msg); process.exitCode = 1; throw new Error(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }

async function shot(page, name) {
    const f = path.join(shotsDir, name);
    await page.screenshot({ path: f, fullPage: false });
    return f;
}

async function nav(page, p) {
    await page.evaluate((pageName) => {
        document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
        const link = document.querySelector(`.nav-links a[data-page="${pageName}"]`);
        if (!link) throw new Error('missing nav ' + pageName);
        link.click();
    }, p);
    await page.waitForTimeout(400);
}

(async () => {
    await new Promise(r => server.listen(4184, r));
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/local/bin/google-chrome' }).catch(() => chromium.launch());
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push('PAGEERROR ' + e.message));
    page.on('console', m => {
        if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('CONSOLE ' + m.text().slice(0, 300));
    });
    page.on('dialog', d => d.accept());
    await page.route(/gstatic|googleapis|jsdelivr|cdnjs|fonts/, r => r.abort());
    await page.goto('http://localhost:4184/admin/');
    await page.waitForSelector('.nav-links a[data-page="customers"]', { timeout: 15000 });

    await page.evaluate(({ NOW, REVIEWER, OTHER, REQ, OTHER_REQ }) => {
        const set = window.__stubSet;
        set('customers', REVIEWER, { name: 'Sam Reviewer', email: REVIEWER, phone: '630-555-0101', last_updated: NOW });
        set('customers', OTHER, { name: 'Pat Other', email: OTHER, phone: '630-555-0102', last_updated: NOW, tags: 'not-an-array' });
        set('requests', REQ, {
            customer_id: REVIEWER, status: 'NEW', created_at: NOW, updated_at: NOW,
            step1_data: { category: 'Cookies', event_date: '2027-01-15', quantity_value: '24', phone: '630-555-0101', fulfillment: 'pickup', rush_flag: false },
        });
        set('requests', OTHER_REQ, {
            customer_id: OTHER, status: 'QUOTING', created_at: NOW, updated_at: NOW,
            step1_data: { category: 'Cakes', event_date: '2027-01-20', quantity_value: '1', fulfillment: 'pickup', rush_flag: false },
        });
    }, { NOW, REVIEWER, OTHER, REQ, OTHER_REQ });
    await page.waitForSelector(`.kanban-card[data-id="${REQ}"]`, { timeout: 8000 });
    await page.waitForTimeout(400);

    // Untagged: no REVIEW badge on the board
    const boardBefore = await page.textContent('#requests-board-view');
    assert(!/REVIEW/.test(boardBefore || ''), 'board should not show REVIEW before tagging');

    await nav(page, 'customers');
    // Customers are cached when their request loads; re-render the table from that cache.
    await page.fill('#customer-search', 'Sam');
    await page.waitForTimeout(300);
    await page.fill('#customer-search', '');
    await page.waitForTimeout(300);
    await page.waitForSelector('#customers-table-body tr');
    const samRow = page.locator('#customers-table-body tr', { hasText: 'Sam Reviewer' });
    assert(await samRow.locator('.btn-review-tag').count() === 1, 'Sam row should have a REVIEW toggle');
    assert(!(await samRow.locator('.btn-review-tag.is-on').count()), 'Sam should start without the REVIEW tag on');

    // Toggle on from the customer row
    await samRow.locator('.btn-review-tag').click();
    await page.waitForTimeout(400);
    const storedOn = await page.evaluate((id) => window.__stubGet('customers', id), REVIEWER);
    assert(Array.isArray(storedOn.tags) && storedOn.tags.includes('REVIEW'), 'toggling on should save tags: ["REVIEW"]');
    assert(await samRow.locator('.btn-review-tag.is-on').count() === 1, 'toggle should show the on state');

    // Open the customer modal and confirm the toggle is on
    await samRow.locator('.btn-edit-customer').click();
    await page.waitForTimeout(300);
    assert(!(await page.$eval('#customer-modal', m => m.classList.contains('hidden'))), 'customer modal should open');
    assert(await page.locator('#edit-cust-review-wrap .btn-review-tag.is-on').count() === 1, 'customer modal toggle should be on');
    await page.evaluate(() => document.getElementById('customer-modal')?.classList.add('hidden'));
    await page.waitForTimeout(200);
    await shot(page, 'review_customer_toggle_on_desktop.png');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await samRow.scrollIntoViewIfNeeded();
    await shot(page, 'review_customer_toggle_on_mobile.png');
    await page.setViewportSize({ width: 1400, height: 1000 });

    // Request board card for Sam shows REVIEW; Pat does not
    await nav(page, 'requests');
    await page.click('#view-board');
    await page.waitForTimeout(300);
    const samCard = page.locator(`.kanban-card[data-id="${REQ}"]`);
    const patCard = page.locator(`.kanban-card[data-id="${OTHER_REQ}"]`);
    assert(await samCard.locator('.tag-review').count() === 1, 'Sam request card should show REVIEW');
    assert(await patCard.locator('.tag-review').count() === 0, 'Pat request card should not show REVIEW');
    await shot(page, 'review_request_card_desktop.png');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.evaluate((id) => {
        const card = document.querySelector(`.kanban-card[data-id="${id}"]`);
        card?.scrollIntoView({ block: 'center' });
    }, REQ);
    await page.waitForTimeout(200);
    await shot(page, 'review_request_card_mobile.png');
    await page.setViewportSize({ width: 1400, height: 1000 });

    // List view
    await page.click('#view-list');
    await page.waitForTimeout(300);
    const listText = await page.textContent('#requests-table-body');
    assert(/Sam Reviewer/.test(listText) && /REVIEW/.test(listText), 'list view should show REVIEW next to Sam');

    // Request detail
    await page.click('#view-board');
    await page.waitForTimeout(200);
    await samCard.click();
    await page.waitForTimeout(400);
    const modalText = await page.textContent('#modal-body');
    assert(/REVIEW/.test(modalText), 'request detail should show REVIEW');
    assert(/complimentary Bostik special cookies/i.test(modalText), 'request detail should mention complimentary cookies');
    await shot(page, 'review_request_detail_desktop.png');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await shot(page, 'review_request_detail_mobile.png');
    await page.setViewportSize({ width: 1400, height: 1000 });

    // Toggle off from the request detail
    await page.locator('#modal-body .btn-review-tag.is-on').click();
    await page.waitForTimeout(400);
    const storedOff = await page.evaluate((id) => window.__stubGet('customers', id), REVIEWER);
    assert(Array.isArray(storedOff.tags) && !storedOff.tags.includes('REVIEW'), 'toggling off should remove REVIEW from tags');
    const modalAfter = await page.textContent('#modal-body');
    assert(!/complimentary Bostik special cookies/i.test(modalAfter || ''), 'request detail should hide the thank-you note after removing the tag');

    await page.evaluate(() => document.getElementById('detail-modal')?.classList.add('hidden'));
    await page.waitForTimeout(200);
    assert(await page.locator(`.kanban-card[data-id="${REQ}"] .tag-review`).count() === 0, 'board card should hide REVIEW after the tag is removed');

    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    console.log('REVIEW tag checks passed');
    console.log('screenshots in', shotsDir);
    await browser.close();
    server.close();
})().catch(err => {
    console.error(err);
    process.exit(1);
});
