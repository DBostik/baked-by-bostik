
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
    getAuth, signInWithEmailAndPassword,
    onAuthStateChanged,
    signOut,
    sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { getFirestore, collection, query, orderBy, onSnapshot, doc, getDoc, setDoc, where, getDocs, updateDoc, deleteDoc, addDoc, serverTimestamp, writeBatch } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { getStorage, ref, getDownloadURL, uploadBytes, deleteObject } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-storage.js";
import { firebaseConfig } from '../js/firebase-config.js';
import { withBuiltinGalleryCategories, selectableGalleryCategories } from '../js/gallery-categories.js';
import { toUploadablePhoto, isHeicUrl, urlHoldsHeic } from './photo-convert.js';
import {
    REFUND_METHODS, round2, signedPaymentAmount, orderGrossPaid, orderAmountRefunded, orderNetCollected,
    orderBalanceDue, refundAvailable, refundRejection, orderAfterRefund, revenueCashEntries, sumNetRevenue
} from './order-money.js';


// Init Firebase
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);

// --- Output encoding (audit Phase 2, Sep 2026) -------------------------------------------------
// Anything that came from a customer (order form, review form), from a Firestore document, or from
// a document id goes through esc() before it is placed inside HTML, in text or in an attribute.
// URLs that came from those sources go through safeUrl(), which only lets this project's Storage
// links into src/href (an empty string otherwise). Never put data inside an inline onclick string:
// use data-* attributes and the delegated handlers below.
function esc(v) {
    return String(v ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
function safeUrl(u) {
    const v = String(u ?? '');
    return (v.startsWith('https://firebasestorage.googleapis.com/') || v.startsWith('https://storage.googleapis.com/')) ? esc(v) : '';
}
// Quotes made before 2026-02-16 saved only the Storage path ("quotes/<id>_<ms>.pdf") in quote_pdf_url,
// not a download link, so safeUrl() rejects them. Accept only that exact shape and ask Storage for the link.
function legacyQuotePath(u) {
    const v = String(u ?? '');
    return /^quotes\/[A-Za-z0-9_-]+\.pdf$/.test(v) ? v : '';
}
async function resolveQuotePdfUrl(req) {
    const direct = safeUrl(req?.quote_pdf_url) ? String(req.quote_pdf_url) : '';
    if (direct) return direct;
    const path = legacyQuotePath(req?.quote_pdf_url);
    if (!path) return '';
    const url = await getDownloadURL(ref(storage, path));
    return safeUrl(url) ? url : '';
}
// --- Business-time helpers (Dec 2026). Revenue months, payment dates and "today" are always
// Chicago time, whatever time zone the browser is in.
const BIZ_TZ = 'America/Chicago';
const chicagoYmdFmt = new Intl.DateTimeFormat('en-CA', { timeZone: BIZ_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
function chicagoYmd(d) { return chicagoYmdFmt.format(d); } // "YYYY-MM-DD"
function chicagoTodayYmd() { return chicagoYmd(new Date()); }
// A "YYYY-MM-DD" from a date box, stored as noon Chicago time so it never flips to the next or previous day
function chicagoNoon(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m) return new Date();
    const guess = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 18)); // 12:00 CST
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: BIZ_TZ, hour: 'numeric', hourCycle: 'h23' }).format(guess));
    return new Date(guess.getTime() - (hour - 12) * 3600000);
}
// Firestore Timestamp, Date or string -> Date (or null)
function toDate(v) {
    if (!v) return null;
    if (typeof v.seconds === 'number') return new Date(v.seconds * 1000);
    if (v instanceof Date) return v;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
}
function fmtMoney(n) {
    const v = Number(n) || 0;
    return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(2);
}
function fmtChicagoDate(d) { return d ? d.toLocaleDateString(undefined, { timeZone: BIZ_TZ }) : 'N/A'; }

// REVIEW tag: Kristen marks a client who wrote a review so their next order shows complimentary cookies.
// Stored on customers/{id}.tags (array). Missing field or a non-array means no tags.
const REVIEW_TAG = 'REVIEW';
function customerTags(cust) {
    return Array.isArray(cust?.tags) ? cust.tags.filter(t => typeof t === 'string') : [];
}
function hasReviewTag(cust) {
    return customerTags(cust).includes(REVIEW_TAG);
}
function reviewBadgeHtml() {
    return '<span class="card-tag tag-review" title="Wrote a review — complimentary Bostik special cookies">REVIEW</span>';
}
function reviewToggleHtml(custId, tagged) {
    if (!custId) return '';
    const on = !!tagged;
    return `<button type="button" class="btn-review-tag${on ? ' is-on' : ''}" data-action="toggle-review-tag" data-cust-id="${esc(custId)}" aria-pressed="${on ? 'true' : 'false'}" title="${on ? 'Remove REVIEW tag' : 'Mark that this client wrote a review'}">${on ? 'REVIEW' : 'Add REVIEW'}</button>`;
}
function reviewThankYouHtml(cust) {
    if (!hasReviewTag(cust)) return '';
    return `<div class="review-thankyou-note">This client wrote a review. Include complimentary Bostik special cookies.</div>`;
}
function customerReviewSectionHtml(custId) {
    const tagged = hasReviewTag(customers[custId]);
    return `
        <label style="display:block; margin-bottom:0.35rem; font-weight:500;">Review thank-you</label>
        <p style="font-size:0.85rem; color:#6b7280; margin:0 0 0.5rem;">If this client wrote a review, tag them REVIEW. Their next order will show the tag so you can include complimentary Bostik special cookies.</p>
        ${reviewToggleHtml(custId, tagged)}`;
}

// Reasons a lead did not move forward (requests.lost_reason). Only shown for DEAD requests.
const LOST_REASONS = ['Ghosted / no response', 'Price', 'Went another direction', 'Date unavailable / booked', 'Timeline too short', 'Just browsing / price shopping', 'Other'];

const IMG_PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#f3f4f6"/><text x="150" y="156" font-family="sans-serif" font-size="18" fill="#9ca3af" text-anchor="middle">Empty</text></svg>');

// State
let currentUser = null;
let requests = [];
let customers = {}; // Cache: { id: { name, email } }
let currentView = 'board'; // 'list' or 'board'
let currentQuoteRequest = null;
let currentQuoteItems = [];
let selectedCustomerIds = new Set(); // ADDED for bulk delete
let orders = []; // ADDED for Milestone 4

// DOM Elements
const els = {
    loading: document.getElementById('loading-overlay'),
    authView: document.getElementById('auth-view'),
    dashboardView: document.getElementById('dashboard-view'),
    loginForm: document.getElementById('login-form'),
    loginError: document.getElementById('login-error'),
    userEmail: document.getElementById('user-email-display'),
    logoutBtn: document.getElementById('logout-btn'),
    // Requests View
    btnViewList: document.getElementById('view-list'),
    btnViewBoard: document.getElementById('view-board'),
    btnViewCalendar: document.getElementById('view-calendar'),
    requestsListView: document.getElementById('requests-list-view'),
    requestsBoardView: document.getElementById('requests-board-view'),
    requestsCalendarView: document.getElementById('requests-calendar-view'), // ADDED
    ledgerTableBody: document.getElementById('ledger-table-body'),
    ledgerEmptyState: document.getElementById('ledger-empty-state'),
    calTitle: document.getElementById('cal-title'),
    calPrev: document.getElementById('cal-prev'),
    calNext: document.getElementById('cal-next'),
    calGrid: document.getElementById('calendar-grid'),
    tableBody: document.getElementById('requests-table-body'),
    boardColumns: {
        NEW: document.getElementById('col-NEW'),
        AWAITING_DETAILS: document.getElementById('col-AWAITING_DETAILS'), // ADDED
        QUOTING: document.getElementById('col-QUOTING'),
        BOOKED: document.getElementById('col-BOOKED'),
        COMPLETED: document.getElementById('col-COMPLETED'),
        DEAD: document.getElementById('col-DEAD')
    },
    // Stats
    countNew: document.getElementById('count-new'),
    countPending: document.getElementById('count-pending'),
    countTotal: document.getElementById('count-total'),
    emptyState: document.getElementById('empty-state'),
    refreshBtn: document.getElementById('refresh-requests'),
    // Modal
    modal: document.getElementById('detail-modal'),
    modalBody: document.getElementById('modal-body'),
    closeModalBtns: document.querySelectorAll('.close-modal'),
    // Quote Modal
    quoteModal: document.getElementById('quote-modal'),
    quoteCustName: document.getElementById('quote-cust-name'),
    quoteReqId: document.getElementById('quote-req-id'),
    quoteItemsBody: document.getElementById('quote-items-body'),
    btnAddItem: document.getElementById('btn-add-item'),
    quoteSubtotal: document.getElementById('quote-subtotal'),
    quoteDelivery: document.getElementById('quote-delivery'),
    quoteRush: document.getElementById('quote-rush'),
    quoteTotal: document.getElementById('quote-total'),
    quoteResult: document.getElementById('quote-result'),
    quotePdfLink: document.getElementById('quote-pdf-link'),
    btnGeneratePdf: document.getElementById('btn-generate-pdf'),
    btnSendEmail: document.getElementById('btn-send-email'),
    // Intake Summary Panel (M18)
    quoteIntakeSummary: document.getElementById('quote-intake-container'),
    quoteIntakeToggle: document.getElementById('quote-intake-toggle'),
    quoteIntakeBody: document.getElementById('quote-intake-body'),
    quoteIntakeDateCat: document.getElementById('quote-intake-date-cat'),
    quoteIntakeFulfillment: document.getElementById('quote-intake-fulfillment'),
    quoteIntakeTheme: document.getElementById('quote-intake-theme'),
    quoteIntakeAllergies: document.getElementById('quote-intake-allergies'),
    quoteIntakeNotes: document.getElementById('quote-intake-notes'),
    quoteIntakePhotos: document.getElementById('quote-intake-photos'),
    // Attachments Area (M18)
    quoteAttachmentInput: document.getElementById('quote-attachment-input'),
    quoteAttachmentPreviews: document.getElementById('quote-attachment-previews'),
    // Customers View
    customerSearch: document.getElementById('customer-search'),
    customersTableBody: document.getElementById('customers-table-body'),
    customersEmptyState: document.getElementById('customers-empty-state'),
    // Bulk Delete
    btnDeleteSelected: document.getElementById('btn-delete-selected'),
    selectedCountSpan: document.getElementById('selected-count'),
    selectAllCheckbox: document.getElementById('select-all-customers'),
    // Customer Modal
    customerModal: document.getElementById('customer-modal'),
    editCustId: document.getElementById('edit-cust-id'),
    editCustName: document.getElementById('edit-cust-name'),
    editCustEmail: document.getElementById('edit-cust-email'),
    editCustPhone: document.getElementById('edit-cust-phone'),
    editCustAddress: document.getElementById('edit-cust-address'),
    editCustNotes: document.getElementById('edit-cust-notes'),
    btnSaveCustomer: document.getElementById('btn-save-customer'),
    // Manual Entry
    btnNewRequest: document.getElementById('btn-new-request'),
    btnAddCustomer: document.getElementById('btn-add-customer'),
    newReqModal: document.getElementById('new-request-modal'),
    newReqForm: document.getElementById('new-req-form'),
    newReqCustomer: document.getElementById('new-req-customer'),
    linkCreateCustInline: document.getElementById('link-create-cust-inline'),
    // Visualization
    globalSearch: document.getElementById('global-search'),
    custHistoryList: document.getElementById('cust-history-list'),
    // Stats - Revenue
    countRevenue: document.getElementById('count-revenue'),
    // Record Deposit
    btnRecordDeposit: document.getElementById('btn-record-deposit'),
    depositModal: document.getElementById('deposit-modal'),
    depositForm: document.getElementById('deposit-form'),
    depositReqId: document.getElementById('deposit-req-id'),
    depositCustId: document.getElementById('deposit-cust-id'),
    depositTotal: document.getElementById('deposit-total'),
    depositAmount: document.getElementById('deposit-amount'),
    depositNote: document.getElementById('deposit-note'),
    depositDate: document.getElementById('deposit-date'),
    // Record Payment
    paymentModal: document.getElementById('payment-modal'),
    paymentForm: document.getElementById('payment-form'),
    paymentOrderId: document.getElementById('payment-order-id'),
    paymentAmount: document.getElementById('payment-amount'),
    paymentNote: document.getElementById('payment-note'),
    paymentDate: document.getElementById('payment-date'),
    paymentMethod: document.getElementById('payment-method'),
    // Record Refund (partial; does not void the order)
    refundModal: document.getElementById('refund-modal'),
    refundForm: document.getElementById('refund-form'),
    refundOrderId: document.getElementById('refund-order-id'),
    refundAmount: document.getElementById('refund-amount'),
    refundNote: document.getElementById('refund-note'),
    refundDate: document.getElementById('refund-date'),
    refundMethod: document.getElementById('refund-method'),
    // Mobile Nav
    mobileMenuBtn: document.getElementById('mobile-menu-btn'),
    sidebarOverlay: document.getElementById('sidebar-overlay'),
    sidebar: document.querySelector('.sidebar')
};

// --- AUTH LOGIC ---

onAuthStateChanged(auth, (user) => {
    currentUser = user;
    if (user) {
        initDashboard(user);
    } else {
        showLogin();
    }
    // Fade out loading
    setTimeout(() => {
        els.loading.classList.add('fade-out');
    }, 500);
});

function showLogin() {
    els.authView.classList.remove('hidden');
    els.dashboardView.classList.add('hidden');
}

async function initDashboard(user) {
    els.authView.classList.add('hidden');
    els.dashboardView.classList.remove('hidden');
    els.userEmail.textContent = user.email;

    // Initial Load
    // Initial Load
    await fetchRequests();

    // Force Board View Default
    switchView('board');

    // Init Drag and Drop
    initDragAndDrop();

    // Init Quote Logic
    initQuoteLogic();

    // Init Customers
    initCustomersLogic();
    await fetchAllCustomers();

    // Init Manual Entry
    initNewRequestLogic();

    // Init Record Deposit (Milestone 4)
    initRecordDepositLogic();
    
    // Init Record Payment (Milestone 23 Phase 4)
    initRecordPaymentLogic();
    initRecordRefundLogic();

    // Init Analytics (Milestone 5)
    initAnalyticsLogic();

    // Init Seasonal Orders
    loadSeasonalOrders();

    // Init Deposit Modal Close Button (User Feedback Fix)
    const depositCloseBtn = els.depositModal.querySelector('.close-modal');
    if (depositCloseBtn) {
        depositCloseBtn.addEventListener('click', () => {
            els.depositModal.classList.add('hidden');
        });
    }

    // Init Payment Modal Close Button
    if (els.paymentModal) {
        const paymentCloseBtn = els.paymentModal.querySelector('.close-modal');
        if (paymentCloseBtn) {
            paymentCloseBtn.addEventListener('click', () => {
                els.paymentModal.classList.add('hidden');
            });
        }
    }

    if (els.refundModal) {
        const refundCloseBtn = els.refundModal.querySelector('.close-modal');
        if (refundCloseBtn) {
            refundCloseBtn.addEventListener('click', () => {
                els.refundModal.classList.add('hidden');
            });
        }
    }

    await fetchOrders(); // Fetch orders for revenue stats

    // Init Global Search
    if (els.globalSearch) {
        els.globalSearch.addEventListener('input', () => {
            renderTable();
            renderBoard();
        });
    }
}

els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.loginError.textContent = '';
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;

    try {
        await signInWithEmailAndPassword(auth, email, password);
    } catch (error) {
        console.error("Login Error:", error);
        els.loginError.textContent = `Error: ${error.code} - ${error.message}`;
        alert(`Login Error Detail:\nCode: ${error.code}\nMessage: ${error.message}`);
    }
});

const togglePasswordBtn = document.getElementById('toggle-password');
if (togglePasswordBtn) {
    // Ensure button is clickable over input
    togglePasswordBtn.style.zIndex = "10";
    togglePasswordBtn.addEventListener('click', (e) => {
        e.preventDefault(); // Prevent accidental submits
        const passwordInput = document.getElementById('password');
        const type = passwordInput.getAttribute('type') === 'password' ? 'text' : 'password';
        passwordInput.setAttribute('type', type);

        // Update Icon
        if (type === 'text') {
            togglePasswordBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="feather feather-eye-off"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M1 1l22 22"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path></svg>';
        } else {
            togglePasswordBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="feather feather-eye"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
        }
    });
}

const forgotPasswordBtn = document.getElementById('forgot-password-btn');
if (forgotPasswordBtn) {
    forgotPasswordBtn.addEventListener('click', async () => {
        const emailInput = document.getElementById('email');
        const email = emailInput.value;
        if (!email) {
            alert("Please enter your email address in the box above first.");
            emailInput.focus();
            return;
        }
        try {
            await sendPasswordResetEmail(auth, email);
            // With Email Enumeration Protection, this may succeed even if email is not found.
            alert(`If an account exists for ${email}, a password reset link has been sent. Please check your inbox and spam folder.`);
        } catch (error) {
            console.error("Reset Error:", error);
            let msg = "Error sending reset email.";
            if (error.code === 'auth/user-not-found') {
                msg = "No admin account found with this email.";
            } else if (error.code === 'auth/invalid-email') {
                msg = "Invalid email address format.";
            }
            alert(msg + "\n\n(Technical: " + error.message + ")");
        }
    });
}

els.logoutBtn.addEventListener('click', () => {
    signOut(auth);
});


// --- NAVIGATION LOGIC ---

document.querySelectorAll('.nav-links a').forEach(link => {
    link.addEventListener('click', (e) => {
        e.preventDefault();

        // Remove active class from all
        document.querySelectorAll('.nav-links li').forEach(li => li.classList.remove('active'));
        // Add to current
        e.currentTarget.parentElement.classList.add('active'); // Use currentTarget

        const pageName = e.currentTarget.dataset.page; // Use currentTarget
        showPage(pageName);

        // Close Mobile Menu
        if (window.innerWidth <= 768) {
            els.sidebar.classList.remove('open');
            els.sidebarOverlay.classList.remove('active');
        }
    });
});

// --- MOBILE MENU LOGIC ---
if (els.mobileMenuBtn) {
    els.mobileMenuBtn.addEventListener('click', () => {
        els.sidebar.classList.add('open');
        els.sidebarOverlay.classList.add('active');
    });
}

if (els.sidebarOverlay) {
    els.sidebarOverlay.addEventListener('click', () => {
        els.sidebar.classList.remove('open');
        els.sidebarOverlay.classList.remove('active');
    });
}

function showPage(pageName) {
    // Hide all main pages
    document.getElementById('page-requests').classList.add('hidden');
    document.getElementById('page-customers').classList.add('hidden');
    const analyticsPage = document.getElementById('page-analytics');
    if (analyticsPage) analyticsPage.classList.add('hidden');
    const galleryPage = document.getElementById('page-gallery');
    if (galleryPage) galleryPage.classList.add('hidden');
    const siteContentPage = document.getElementById('page-sitecontent');
    if (siteContentPage) siteContentPage.classList.add('hidden');
    const reviewsPage = document.getElementById('page-reviews');
    if (reviewsPage) reviewsPage.classList.add('hidden');
    const ledgerPage = document.getElementById('page-ledger');
    if (ledgerPage) ledgerPage.classList.add('hidden');
    const seasonalPage = document.getElementById('page-seasonal');
    if (seasonalPage) seasonalPage.classList.add('hidden');
    // Costing pages (Milestone 24) are rendered by /admin/costing.js; hide them here so switching away works.
    document.querySelectorAll('.costing-page').forEach(p => p.classList.add('hidden'));

    // Show target
    const target = document.getElementById(`page-${pageName}`);
    if (target) target.classList.remove('hidden');

    // Initialize page-specific data
    if (pageName === 'gallery') {
        initGallery();
    } else if (pageName === 'sitecontent') {
        initSiteContent();
    } else if (pageName === 'reviews') {
        initReviews();
    } else if (pageName === 'ledger') {
        renderLedgerTable();
    } else if (pageName === 'seasonal') {
        // already loaded via listener, but could refresh here
    }
}


// --- VIEW SWITCHING ---

let currentCalDate = new Date(); // State for Calendar

els.btnViewList.addEventListener('click', () => switchView('list'));
els.btnViewBoard.addEventListener('click', () => switchView('board'));
if (els.btnViewCalendar) els.btnViewCalendar.addEventListener('click', () => switchView('calendar'));

if (els.calPrev) els.calPrev.addEventListener('click', () => changeCalMonth(-1));
if (els.calNext) els.calNext.addEventListener('click', () => changeCalMonth(1));

function switchView(view) {
    currentView = view;

    // Reset buttons
    els.btnViewList.classList.remove('active');
    els.btnViewBoard.classList.remove('active');
    if (els.btnViewCalendar) els.btnViewCalendar.classList.remove('active');

    // Hide Views
    els.requestsListView.classList.add('hidden');
    els.requestsBoardView.classList.add('hidden');
    if (els.requestsCalendarView) els.requestsCalendarView.classList.add('hidden');

    if (view === 'list') {
        els.btnViewList.classList.add('active');
        els.requestsListView.classList.remove('hidden');
    } else if (view === 'board') {
        els.btnViewBoard.classList.add('active');
        els.requestsBoardView.classList.remove('hidden');
    } else if (view === 'calendar') {
        if (els.btnViewCalendar) els.btnViewCalendar.classList.add('active');
        if (els.requestsCalendarView) els.requestsCalendarView.classList.remove('hidden');
        renderCalendar();
    }
}

function changeCalMonth(delta) {
    currentCalDate.setMonth(currentCalDate.getMonth() + delta);
    renderCalendar();
}

function renderCalendar() {
    if (!els.calGrid) return;

    const year = currentCalDate.getFullYear();
    const month = currentCalDate.getMonth();

    // Update Title
    els.calTitle.textContent = currentCalDate.toLocaleDateString('default', { month: 'long', year: 'numeric' });

    // Clear Grid (keep headers)
    const headers = els.calGrid.querySelectorAll('.cal-day-header');
    els.calGrid.innerHTML = '';
    headers.forEach(h => els.calGrid.appendChild(h));

    // Calculate Days
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    const daysInMonth = lastDay.getDate();
    const startDay = firstDay.getDay(); // 0 = Sun

    // Empty cells before start
    for (let i = 0; i < startDay; i++) {
        const cell = document.createElement('div');
        cell.className = 'cal-day empty';
        els.calGrid.appendChild(cell);
    }

    // Days
    for (let day = 1; day <= daysInMonth; day++) {
        const cell = document.createElement('div');
        cell.className = 'cal-day';
        cell.innerHTML = `<div class="day-num">${day}</div>`;

        // Find events
        const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

        // Filter requests for this date
        const events = [];
        requests.forEach(r => {
            if (r.step1_data && r.step1_data.event_date) {
                if (r.step1_data.event_date === dateStr && r.status !== 'DEAD') {
                    events.push({ req: r, type: 'normal' });
                }
                if (r.status === 'COMPLETED') {
                    const [y, m, d] = r.step1_data.event_date.split('-');
                    const targetDate = new Date(y, m - 1, d);
                    targetDate.setDate(targetDate.getDate() + 14);
                    const targetDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;
                    if (targetDateStr === dateStr) {
                        events.push({ req: r, type: 'reminder' });
                    }
                }
            }
        });

        events.forEach(item => {
            const req = item.req;
            const eventEl = document.createElement('div');
            if (item.type === 'reminder') {
                eventEl.className = `cal-event`;
                eventEl.style.backgroundColor = '#8b5cf6';
                eventEl.style.color = '#fff';
                eventEl.textContent = `💌 Send Card: ${customers[req.customer_id]?.name || 'Unknown'}`;
                eventEl.title = `Reminder to send thank you card`;
            } else {
                eventEl.className = `cal-event status-${req.status}`;
                eventEl.textContent = `${customers[req.customer_id]?.name || 'Unknown'} - ${req.step1_data.category}`;
                eventEl.title = `${req.status}`;
            }
            eventEl.onclick = () => openModal(req.id);
            cell.appendChild(eventEl);
        });

        els.calGrid.appendChild(cell);
    }
}

// --- DASHBOARD DATA ---

els.refreshBtn.addEventListener('click', async () => {
    // Visual feedback
    const icon = els.refreshBtn.querySelector('svg');
    icon.style.animation = "spin 1s linear infinite";
    els.refreshBtn.disabled = true;

    await fetchRequests();

    // Stop animation
    setTimeout(() => {
        icon.style.animation = "";
        els.refreshBtn.disabled = false;
    }, 500);
});

let unsubscribeRequests = null;

async function fetchRequests() {
    if (unsubscribeRequests) unsubscribeRequests();

    const q = query(collection(db, "requests"), orderBy("created_at", "desc"));

    unsubscribeRequests = onSnapshot(q, async (snapshot) => {
        requests = [];
        const missingCustomerIds = new Set();

        snapshot.forEach(doc => {
            const data = doc.data();
            data.id = doc.id;
            // Normalize status just in case
            if (!data.status) data.status = 'NEW';

            requests.push(data);
            if (data.customer_id && !customers[data.customer_id]) {
                missingCustomerIds.add(data.customer_id);
            }
        });

        // Batch fetch missing customers
        if (missingCustomerIds.size > 0) {
            const ids = Array.from(missingCustomerIds);
            const chunks = chunkArray(ids, 10);

            for (const chunk of chunks) {
                await Promise.all(chunk.map(fetchCustomer));
            }
        }

        renderTable();
        renderBoard();
        updateStats();
    }, (error) => {
        console.error("Error fetching requests:", error);
        if (error.code === 'permission-denied') {
            alert("Permissions Error: Ensure you are logged in as an admin.");
        }
    });
}

function updateStats() {
    const newCount = requests.filter(r => r.status === 'NEW').length;
    const pendingCount = requests.filter(r => ['AWAITING_DETAILS', 'QUOTING'].includes(r.status)).length;
    const totalCount = requests.length;

    const bookedCount = requests.filter(r => r.status === 'BOOKED' || r.status === 'COMPLETED').length;
    const deadCount = requests.filter(r => r.status === 'DEAD').length;
    const conversionRate = (bookedCount + deadCount) > 0 ? Math.round((bookedCount / (bookedCount + deadCount)) * 100) : 0;

    if (els.countNew) els.countNew.textContent = newCount;
    if (els.countPending) els.countPending.textContent = pendingCount;
    if (els.countTotal) els.countTotal.textContent = totalCount;
    
    const countConversion = document.getElementById('count-conversion');
    if (countConversion) countConversion.textContent = `${conversionRate}%`;

    // Why leads didn't move forward (DEAD requests with a lost_reason)
    const lostSummary = document.getElementById('lost-reasons-summary');
    if (lostSummary) {
        const reasonCounts = {};
        let unset = 0;
        requests.filter(r => r.status === 'DEAD').forEach(r => {
            if (r.lost_reason) reasonCounts[r.lost_reason] = (reasonCounts[r.lost_reason] || 0) + 1;
            else unset++;
        });
        const parts = Object.keys(reasonCounts).sort((a, b) => reasonCounts[b] - reasonCounts[a]).map(k => `${k}: ${reasonCounts[k]}`);
        if (unset) parts.push(`No reason set: ${unset}`);
        lostSummary.textContent = parts.length ? `Didn't move forward · ${parts.join(' · ')}` : '';
    }

    // Revenue Stat (Milestone 4 - Refined: Cash Collected)
    if (els.countRevenue) {
        // Net cash collected: amount_paid minus any partial refunds. Voided orders are not revenue.
        // Orders with no amount_refunded count exactly as they did before (the whole amount_paid).
        let totalRevenue = sumNetRevenue(orders);
        
        // Add Seasonal Revenue
        if (typeof seasonalOrders !== 'undefined') {
            totalRevenue += seasonalOrders.reduce((sum, order) => {
                if (order.status === 'CONFIRMED' || order.status === 'COMPLETED') {
                    return sum + (parseFloat(order.total_price) || 0);
                }
                return sum;
            }, 0);
        }

        els.countRevenue.textContent = `$${totalRevenue.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
    }

    // Update Analytics Charts if available
    if (typeof updateCharts === 'function') {
        updateCharts();
    }
}

let unsubscribeOrders = null;

// --- Payments cache (Dec 2026): orders/{id}/payments, read once per order and again whenever the order's
// amount_paid, amount_refunded, or updated_at changes. Feeds the monthly chart (revenue by payment date)
// and request details. Amounts in the cache are signed: a refund is negative.
let orderPayments = {}; // orderId -> { key, list: [{ id, amount, kind, date, method, note }], retried }
function paymentsKey(o) { return `${o.updated_at?.seconds ?? String(o.updated_at || '')}|${o.amount_paid}|${o.amount_refunded || 0}`; }
function paymentsSum(list) { return round2(list.reduce((s, p) => s + (Number(p.amount) || 0), 0)); }
async function loadOrderPayments(order, retried = false) {
    try {
        const snap = await getDocs(collection(db, "orders", order.id, "payments"));
        const list = [];
        snap.docs.forEach(d => {
            const p = d.data();
            const amount = signedPaymentAmount(p);
            list.push({
                id: d.id,
                amount,
                kind: p.kind === 'refund' || amount < 0 ? 'refund' : 'payment',
                date: toDate(p.date),
                method: p.method || '',
                note: p.note || ''
            });
        });
        list.sort((a, b) => (a.date?.getTime() || 0) - (b.date?.getTime() || 0));
        orderPayments[order.id] = { key: paymentsKey(order), list, retried };
        // A brand-new order can be read a moment before its first payment lands; look once more.
        // Compare to net collected so a refund (negative row) still counts as reconciled.
        if (!retried && Math.abs(paymentsSum(list) - orderNetCollected(order)) > 0.005) {
            setTimeout(() => {
                const cur = orders.find(o => o.id === order.id);
                if (cur) loadOrderPayments(cur, true).then(onPaymentsLoaded);
            }, 3000);
        }
    } catch (err) {
        console.warn('Could not load payments for order', order.id, err);
    }
}
function onPaymentsLoaded() {
    if (typeof updateCharts === 'function') updateCharts();
    refreshModalPayments();
}
async function refreshPaymentsCache() {
    const ids = new Set(orders.map(o => o.id));
    Object.keys(orderPayments).forEach(id => { if (!ids.has(id)) delete orderPayments[id]; });
    const stale = orders.filter(o => !orderPayments[o.id] || orderPayments[o.id].key !== paymentsKey(o));
    if (stale.length === 0) return;
    await Promise.all(stale.map(o => loadOrderPayments(o)));
    onPaymentsLoaded();
}

async function fetchOrders() {
    if (unsubscribeOrders) unsubscribeOrders();
    const q = query(collection(db, "orders")); // Simple fetch all for now
    unsubscribeOrders = onSnapshot(q, (snapshot) => {
        orders = [];
        snapshot.forEach(doc => {
            orders.push({ id: doc.id, ...doc.data() });
        });
        updateStats();
        renderLedgerTable();
        refreshPaymentsCache();
    }, (error) => {
        console.error("Error fetching orders:", error);
    });
}

async function deleteOrderAndPayments(orderId) {
    try {
        const paymentsRef = collection(db, "orders", orderId, "payments");
        const pmtsSnap = await getDocs(paymentsRef);
        const batch = writeBatch(db);
        pmtsSnap.forEach(docSnap => batch.delete(docSnap.ref));
        await batch.commit();

        await deleteDoc(doc(db, "orders", orderId));
    } catch(err) {
        console.error("Error deleting order", err);
        throw err;
    }
}

function renderLedgerTable() {
    if (!els.ledgerTableBody) return;
    els.ledgerTableBody.innerHTML = '';

    if (orders.length === 0) {
        els.ledgerEmptyState.classList.remove('hidden');
        return;
    }
    els.ledgerEmptyState.classList.add('hidden');

    const sortedOrders = [...orders].sort((a, b) => {
        const da = a.created_at?.seconds || new Date(a.date || 0).getTime()/1000;
        const db = b.created_at?.seconds || new Date(b.date || 0).getTime()/1000;
        return db - da;
    });

    sortedOrders.forEach(o => {
        const dateStr = o.created_at ? new Date(o.created_at.seconds * 1000).toLocaleDateString() : (o.date || 'N/A');
        const amountTotal = parseFloat(o.total_price) || 0;
        const grossPaid = orderGrossPaid(o);
        const refunded = orderAmountRefunded(o);
        const netCollected = orderNetCollected(o);
        const status = o.status || 'ACTIVE';
        // No refund: the cell is the same amount_paid figure as before. With a refund, the figure is net cash.
        const collectedCell = refunded > 0.004
            ? `<div style="font-weight:600;">${esc(fmtMoney(netCollected))}</div><div class="text-muted" style="font-size:0.75rem;">Paid ${esc(fmtMoney(grossPaid))} · <span class="badge-refund">Refund</span> ${esc(fmtMoney(refunded))}</div>`
            : esc(fmtMoney(grossPaid));

        // Human-readable customer name lookup
        const custName = customers[o.customer_id]?.name || o.customer_name || 'Unknown';
        const shortId = (o.request_id || o.id || '').slice(-8);
        const displayId = `${custName} · #${shortId}`;

        const tr = document.createElement('tr');
        tr.style.cursor = 'pointer';
        tr.innerHTML = `
            <td>${dateStr}</td>
            <td><strong>${esc(displayId)}</strong></td>
            <td>${esc(fmtMoney(amountTotal))}</td>
            <td>${collectedCell}</td>
            <td><span class="status-badge status-${esc(status)}">${esc(status)}</span></td>
            <td>
                <button class="btn-sm btn-delete-order" data-id="${esc(o.id)}" style="color:#dc2626; background:none; border:none; text-decoration:underline; font-size:0.8rem; cursor:pointer;" title="Permanently delete this order and its payments">Delete order</button>
            </td>
        `;

        // Clicking the row opens the request detail modal
        tr.addEventListener('click', () => {
            const reqId = o.request_id || o.id;
            if (reqId) openModal(reqId);
        });

        // Prevent Delete button click from bubbling up to the row click
        tr.querySelector('.btn-delete-order').addEventListener('click', async (e) => {
            e.stopPropagation();
            if (confirm('Are you sure you want to PERMANENTLY delete this order and its payments? This cannot be undone.')) {
                try {
                    await deleteOrderAndPayments(o.id);
                    alert("Order deleted successfully.");
                } catch(err) {
                    alert("Failed to delete order.");
                }
            }
        });
        els.ledgerTableBody.appendChild(tr);
    });
}

async function fetchCustomer(id) {
    if (customers[id]) return;
    try {
        const docRef = doc(db, "customers", id);
        const docSnap = await getDoc(docRef);
        if (docSnap.exists()) {
            customers[id] = docSnap.data();
        } else {
            customers[id] = { name: "Unknown" };
        }
    } catch (e) {
        console.error("Error loading customer", id, e);
        customers[id] = { name: "Error" };
    }
}

function renderTable() {
    els.tableBody.innerHTML = '';

    // Filter Requests
    const term = els.globalSearch ? els.globalSearch.value.toLowerCase() : '';
    const filtered = requests.filter(req => {
        if (!term) return true;
        // a customer record can be missing or have no email; the search must never throw (audit A4)
        const c = customers[req.customer_id] || {};
        const custName = String(c.name || '').toLowerCase();
        const custEmail = String(c.email || '').toLowerCase();
        const id = String(req.id || '').toLowerCase();
        return custName.includes(term) || custEmail.includes(term) || id.includes(term);
    });

    if (filtered.length === 0) {
        els.emptyState.classList.remove('hidden');
        return;
    }
    els.emptyState.classList.add('hidden');

    filtered.forEach(req => {
        const tr = document.createElement('tr');

        // Data prep
        const date = req.created_at ? new Date(req.created_at.seconds * 1000).toLocaleDateString() : 'N/A';
        const custName = customers[req.customer_id] ? customers[req.customer_id].name : 'Loading...';
        const eventDate = req.step1_data?.event_date || '-';
        const type = req.step1_data?.category || '-';
        const status = req.status || 'NEW';
        const hasAllergy = req.step2_data?.allergies === 'yes';
        const allergyDetails = req.step2_data?.allergy_details || 'Allergy noted';
        const allergyIcon = hasAllergy
            ? ` <span class="allergy-indicator" title="⚠️ ALLERGY: ${esc(allergyDetails)}">⚠️</span>`
            : '';
        const reviewIcon = hasReviewTag(customers[req.customer_id]) ? ` ${reviewBadgeHtml()}` : '';

        tr.innerHTML = `
            <td>${esc(date)}</td>
            <td><strong>${esc(custName)}</strong>${allergyIcon}${reviewIcon}</td>
            <td>${esc(eventDate)}</td>
            <td>${esc(type)}</td>
            <td><span class="status-badge status-${esc(status)}">${esc(status)}</span></td>
            <td>
                <button class="btn-sm btn-view" data-id="${esc(req.id)}">View</button>
            </td>
        `;

        els.tableBody.appendChild(tr);
    });

    // Re-attach listeners
    els.tableBody.querySelectorAll('.btn-view').forEach(btn => {
        btn.addEventListener('click', () => openModal(btn.dataset.id));
    });
}


function renderBoard() {
    // Ensure ALL columns are found (Lazy re-fetch if any are missing)
    if (!els.boardColumns.NEW || !els.boardColumns.AWAITING_DETAILS || !els.boardColumns.QUOTING) {
        console.log("Re-fetching board columns...");
        els.boardColumns.NEW = document.getElementById('col-NEW');
        els.boardColumns.AWAITING_DETAILS = document.getElementById('col-AWAITING_DETAILS');
        els.boardColumns.QUOTING = document.getElementById('col-QUOTING');
        els.boardColumns.BOOKED = document.getElementById('col-BOOKED');
        els.boardColumns.COMPLETED = document.getElementById('col-COMPLETED');
        els.boardColumns.DEAD = document.getElementById('col-DEAD');
    }

    // Verify critical elements exists
    if (!els.boardColumns.NEW) {
        console.error("Board columns not found in DOM");
        return;
    }

    // Clear columns
    Object.values(els.boardColumns).forEach(col => {
        if (col) col.innerHTML = '';
    });

    console.log(`Rendering Board. Total Requests: ${requests.length}`);

    // Filter Requests
    const term = els.globalSearch ? els.globalSearch.value.toLowerCase() : '';
    const filtered = requests.filter(req => {
        if (!term) return true;
        // a customer record can be missing or have no email; the search must never throw (audit A4)
        const c = customers[req.customer_id] || {};
        const custName = String(c.name || '').toLowerCase();
        const custEmail = String(c.email || '').toLowerCase();
        const id = String(req.id || '').toLowerCase();
        return custName.includes(term) || custEmail.includes(term) || id.includes(term);
    });

    filtered.forEach(req => {
        // Robust status normalization
        let rawStatus = req.status || 'NEW';
        if (typeof rawStatus !== 'string') rawStatus = 'NEW';
        const status = rawStatus.trim().toUpperCase();

        // Debug log for tricky statuses
        // console.log(`Req ${req.id} status: ${status}`);

        // Skip if status not in our columns (e.g. DECLINED or custom)
        if (!els.boardColumns[status]) {
            console.warn("Skipping request with unknown status:", status, req.id);
            return;
        }

        const custName = customers[req.customer_id] ? customers[req.customer_id].name : 'Loading...';

        let date = 'N/A';
        if (req.created_at) {
            // Handle both Firestore Timestamp and plain strings/dates if mismatched
            const seconds = req.created_at.seconds || (new Date(req.created_at).getTime() / 1000);
            if (seconds) {
                date = new Date(seconds * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
            }
        }

        // Determine Icon based on Category
        const cat = (req.step1_data?.category || '').toLowerCase();
        let iconPath = '';
        /* SVG Paths (Better Quality) */
        if (cat.includes('cake') && !cat.includes('cup')) {
            // Cake Slice Icon
            iconPath = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M20 21v-8a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M4 16s.5-1 2-1 2.5 1 4 1 2.5-1 4-1 2.5 1 4 1 2-1 2-1"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M2 21h20"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7 8v2"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 8v2"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M17 8v2"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7 4h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 4h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M17 4h.01"/>';
        } else if (cat.includes('cupcake') || cat.includes('cup')) {
            // Cupcake Icon
            iconPath = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M5 21c-1.125-9.625 2-10 7-10s8.125.375 7 10"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M5 21h14"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M5 21s1-6 2-6 5 6 5 6 4-6 5-6 2 6 2 6"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 11C8 2 16 2 12 11z"/>';
        } else if (cat.includes('cookie')) {
            // Cookie Icon (Circle with dots)
            iconPath = '<circle cx="12" cy="12" r="10" stroke-width="1.5"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8.5 9.5h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.5 11.5h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.5 15.5h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 8h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 12h.01"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 7h.01"/>';
        } else {
            // Default "Bag" Icon
            iconPath = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" />';
        }

        const card = document.createElement('div');
        card.className = `kanban-card status-${status}`;
        card.draggable = true;
        card.dataset.id = req.id;

        card.innerHTML = `
            <div class="card-header">
                <span class="card-date">${esc(date)}</span>
                <div class="card-icon" title="${esc(req.step1_data?.category || 'Order')}">
                    <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" style="opacity:0.6;">
                        ${iconPath}
                    </svg>
                </div>
            </div>
            <strong class="card-title">${esc(custName)}</strong>
            
            <div class="card-body-compact">
                <div class="card-row">
                    <span>${esc(req.step1_data?.category || 'General')}</span>
                    ${req.step1_data?.quantity_value ? `<span>· ${esc(req.step1_data.quantity_value)}</span>` : ''}
                </div>
                 ${req.step1_data?.event_date ? `<div class="card-row text-xs">${esc(req.step1_data.event_date)}</div>` : ''}
            </div>

            ${req.step1_data?.rush_flag ? '<span class="card-tag tag-rush">URGENT</span>' : ''}
            ${req.step2_data?.allergies === 'yes' ? `<span class="card-tag tag-allergy" title="${esc(req.step2_data?.allergy_details || 'Allergy noted')}">⚠️ ALLERGY</span>` : ''}
            ${hasReviewTag(customers[req.customer_id]) ? reviewBadgeHtml() : ''}
        `;

        // Drag listeners for Card
        card.addEventListener('dragstart', handleDragStart);
        card.addEventListener('dragend', handleDragEnd);

        // Click listener for Card (Open Modal)
        card.addEventListener('click', () => {
            openModal(req.id);
        });

        // Add staggered animation delay
        // We can just rely on built-in animation, but for true stagger on load we need index.
        // Since we are iterating all requests, we aren't iterating per column easily with index.
        // Let's just set a random small delay or depend on natural render.
        // Or better: set a style that depends on something unique if possible, but random is fun for "organic" feel.
        card.style.animationDelay = `${Math.random() * 0.3}s`;

        els.boardColumns[status].appendChild(card);
    });

    // Update Counts in Headers
    document.querySelectorAll('.board-column').forEach(col => {
        const countSpan = col.querySelector('.column-count');
        const contentDiv = col.querySelector('.column-content');
        if (countSpan && contentDiv) {
            countSpan.textContent = contentDiv.children.length;
        }
    });
}

// --- DRAG AND DROP LOGIC ---

let draggedItem = null;

function initDragAndDrop() {
    const columns = document.querySelectorAll('.board-column');

    columns.forEach(column => {
        column.addEventListener('dragover', e => {
            e.preventDefault(); // Allow drop
            column.style.background = '#e5e7eb'; // Highlight
        });

        column.addEventListener('dragleave', e => {
            column.style.background = '#f3f4f6'; // Reset
        });

        column.addEventListener('drop', async e => {
            e.preventDefault();
            column.style.background = '#f3f4f6';

            if (!draggedItem) return;

            const newStatus = column.dataset.status;
            const requestId = draggedItem.dataset.id;

            // Optimistic UI Update handled by renderBoard when snapshot fires, 
            // but we can move it visually just to be snappy if we want.
            // For now, let's rely on Firestore real-time update.

            try {
                const reqRef = doc(db, "requests", requestId);
                await updateDoc(reqRef, {
                    status: newStatus,
                    updated_at: new Date()
                });
                console.log(`Updated request ${requestId} to ${newStatus}`);
                // Moved to Dead: open the details so the reason can be picked right away
                if (newStatus === 'DEAD' && typeof openModal === 'function') openModal(requestId);
            } catch (error) {
                console.error("Error updating status:", error);
                alert("Failed to update status.");
            }
        });
    });
}

function handleDragStart(e) {
    draggedItem = this;
    setTimeout(() => this.classList.add('dragging'), 0);
}

function handleDragEnd(e) {
    this.classList.remove('dragging');
    draggedItem = null;
}


// --- MODAL & DETAIL VIEW ---

// State for Modal Editing
let isEditMode = false;
let currentModalRequestId = null;

// Buttons inside the detail modal carry data-action attributes (never inline onclick with data in it)
if (els.modalBody) {
    els.modalBody.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="resend-quote"]');
        if (btn) { e.preventDefault(); window.resendQuote(btn.dataset.id); return; }
        const pdfLink = e.target.closest('[data-action="open-legacy-quote-pdf"]');
        if (pdfLink) { e.preventDefault(); openLegacyQuotePdf(pdfLink.dataset.id); return; }
        const notesBtn = e.target.closest('[data-action="save-customer-notes"]');
        if (notesBtn) { e.preventDefault(); saveCustomerNotes(notesBtn); return; }
        const lostBtn = e.target.closest('[data-action="save-lost-reason"]');
        if (lostBtn) { e.preventDefault(); saveLostReason(lostBtn); return; }
        const reviewBtn = e.target.closest('[data-action="toggle-review-tag"]');
        if (reviewBtn) { e.preventDefault(); toggleReviewTag(reviewBtn.dataset.custId, reviewBtn); }
    });
    // Show the "Other" box only when Other is chosen
    els.modalBody.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'modal-lost-reason') {
            const other = document.getElementById('modal-lost-reason-other');
            if (other) other.style.display = e.target.value === 'Other' ? '' : 'none';
        }
    });
}

// Opens an old quote whose record holds only a Storage path. The tab is opened right away, inside the tap,
// so iPhone Safari doesn't block it, then pointed at the link once Storage returns it.
async function openLegacyQuotePdf(requestId) {
    const req = requests.find(r => r.id === requestId);
    const win = window.open('', '_blank');
    try {
        const url = await resolveQuotePdfUrl(req);
        if (!url) throw new Error('No PDF link for this quote');
        if (win) { win.opener = null; win.location.href = url; } else { window.location.href = url; }
    } catch (err) {
        if (win) win.close();
        console.error('Could not open the old quote PDF', err);
        alert('Could not open this quote PDF. It may have been deleted from storage.');
    }
}

function openModal(requestId) {
    currentModalRequestId = requestId;
    isEditMode = false; // Reset to view mode
    renderModal();
    els.modal.classList.remove('hidden');
}

function renderModal() {
    const req = requests.find(r => r.id === currentModalRequestId);
    if (!req) return;
    const cust = customers[req.customer_id] || {};

    els.modalBody.innerHTML = renderModalBody(req, cust, isEditMode);

    updateModalFooter(req);
}

// --- Request details additions (Dec 2026) -------------------------------------------------------
function linkedOrderFor(req) {
    return orders.find(o => o.request_id === req.id || o.id === req.id) || null;
}
// Customer notes live on the customer record (customers/{id}.customer_notes), separate from order notes
function customerNotesHtml(req, cust) {
    if (!req.customer_id) return '';
    return `
                    <div class="info-group" style="margin-top:0.5rem; border-top:1px dashed #eee; padding-top:0.5rem;">
                        <label for="modal-customer-notes">Customer notes <span class="text-muted" style="font-weight:normal;">(about the person, not this order)</span></label>
                        <textarea id="modal-customer-notes" rows="3" placeholder="Spouse's name, preferences, why they didn't order..." style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px; font-family:inherit;">${esc(cust.customer_notes || '')}</textarea>
                        <button type="button" data-action="save-customer-notes" data-cust-id="${esc(req.customer_id)}" class="btn-secondary btn-sm" style="margin-top:0.25rem;">Save customer notes</button>
                    </div>`;
}
function paymentRowsHtml(orderId) {
    const cached = orderPayments[orderId];
    if (!cached) return '<p class="text-muted text-sm">Loading payments…</p>';
    if (cached.list.length === 0) return '<p class="text-muted text-sm">No payments recorded yet.</p>';
    return `<table class="data-table" style="width:100%; font-size:0.85rem;">
        <thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Note</th></tr></thead>
        <tbody>${cached.list.map(p => {
            const refund = p.kind === 'refund' || (Number(p.amount) || 0) < 0;
            const amountStyle = refund ? ' style="color:#b91c1c; font-weight:600;"' : '';
            const badge = refund ? ' <span class="badge-refund">Refund</span>' : '';
            return `<tr><td>${esc(fmtChicagoDate(p.date))}</td><td${amountStyle}>${esc(fmtMoney(p.amount))}${badge}</td><td>${esc(p.method || '-')}</td><td>${esc(p.note || '')}</td></tr>`;
        }).join('')}</tbody>
    </table>`;
}
// Paid is gross cash received. Balance due is the quote minus that, so a partial refund does not
// make a paid order look unpaid. Refunded and net collected appear only once a refund exists.
function paymentsSummaryHtml(order) {
    const total = round2(parseFloat(order.total_price) || 0);
    const gross = orderGrossPaid(order);
    const refunded = orderAmountRefunded(order);
    const net = orderNetCollected(order);
    const diff = orderBalanceDue(order);
    const balanceLabel = diff < -0.004 ? 'Overpaid' : 'Balance due';
    const balanceColor = diff > 0.004 ? '#dc2626' : (diff < -0.004 ? '#d97706' : '#10b981');
    const refundedHtml = refunded > 0.004 ? `
                        <div class="info-group"><label>Refunded</label><div class="info-value text-lg" style="color:#b91c1c;">${esc(fmtMoney(refunded))}</div></div>
                        <div class="info-group"><label>Net collected</label><div class="info-value text-lg">${esc(fmtMoney(net))}</div></div>` : '';
    return `
                    <div style="display:flex; gap:2rem; flex-wrap:wrap; margin-bottom:0.75rem;">
                        <div class="info-group"><label>Order total</label><div class="info-value text-lg">${esc(fmtMoney(total))}</div></div>
                        <div class="info-group"><label>Paid</label><div class="info-value text-lg" style="color:#10b981;">${esc(fmtMoney(gross))}</div></div>
                        ${refundedHtml}
                        <div class="info-group"><label>${balanceLabel}</label><div class="info-value text-lg" style="color:${balanceColor}; font-weight:bold;">${esc(fmtMoney(Math.abs(diff)))}</div></div>
                    </div>`;
}
function paymentsCardHtml(req) {
    const order = linkedOrderFor(req);
    if (!order) return '';
    return `
            <div class="modal-card full-width">
                <div class="modal-card-header">PAYMENTS${order.status === 'VOIDED' ? ' <span class="status-badge status-VOIDED" style="margin-left:0.5rem;">VOIDED</span>' : ''}</div>
                <div class="modal-card-body">
                    <div id="modal-payments-summary">${paymentsSummaryHtml(order)}</div>
                    <div id="modal-payments-list" data-order-id="${esc(order.id)}">${paymentRowsHtml(order.id)}</div>
                </div>
            </div>`;
}
// Refresh the payments summary and list in an open request modal (keeps anything typed in the notes box)
function refreshModalPayments() {
    const box = document.getElementById('modal-payments-list');
    if (!box || !box.dataset.orderId) return;
    const order = orders.find(o => o.id === box.dataset.orderId);
    const summary = document.getElementById('modal-payments-summary');
    if (order && summary) summary.innerHTML = paymentsSummaryHtml(order);
    box.innerHTML = paymentRowsHtml(box.dataset.orderId);
}
// "Reason not moving forward": only for DEAD requests. Stored as requests.lost_reason / lost_reason_other.
function lostReasonCardHtml(req) {
    if (req.status !== 'DEAD') return '';
    const cur = req.lost_reason || '';
    const isOther = cur === 'Other';
    return `
            <div class="modal-card full-width">
                <div class="modal-card-header">REASON NOT MOVING FORWARD</div>
                <div class="modal-card-body">
                    <div style="display:flex; gap:0.5rem; flex-wrap:wrap; align-items:center;">
                        <select id="modal-lost-reason" style="padding:6px; border:1px solid #ccc; border-radius:4px; min-width:220px;">
                            <option value="">Choose a reason…</option>
                            ${LOST_REASONS.map(r => `<option value="${esc(r)}" ${cur === r ? 'selected' : ''}>${esc(r)}</option>`).join('')}
                            ${cur && !LOST_REASONS.includes(cur) ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : ''}
                        </select>
                        <input type="text" id="modal-lost-reason-other" maxlength="500" placeholder="What happened?" value="${esc(req.lost_reason_other || '')}" style="flex:1; min-width:200px; padding:6px; border:1px solid #ccc; border-radius:4px;${isOther ? '' : ' display:none;'}">
                        <button type="button" data-action="save-lost-reason" data-id="${esc(req.id)}" class="btn-secondary btn-sm">Save reason</button>
                    </div>
                </div>
            </div>`;
}
async function saveCustomerNotes(btn) {
    const custId = btn.dataset.custId;
    const box = document.getElementById('modal-customer-notes');
    if (!custId || !box) return;
    const notes = box.value.trim();
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = 'Saving...';
    try {
        await updateDoc(doc(db, "customers", custId), { customer_notes: notes, updated_at: new Date() });
        customers[custId] = { ...(customers[custId] || {}), customer_notes: notes };
        btn.textContent = 'Saved ✓';
        setTimeout(() => { btn.textContent = old; }, 1500);
    } catch (err) {
        console.error('Could not save customer notes', err);
        alert('Could not save customer notes. The customer record may be missing.');
        btn.textContent = old;
    } finally {
        btn.disabled = false;
    }
}
async function saveLostReason(btn) {
    const reqId = btn.dataset.id;
    const sel = document.getElementById('modal-lost-reason');
    const other = document.getElementById('modal-lost-reason-other');
    if (!reqId || !sel) return;
    const reason = sel.value;
    const otherText = reason === 'Other' && other ? other.value.trim() : '';
    if (reason === 'Other' && !otherText) { alert('Please type the reason.'); return; }
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = 'Saving...';
    try {
        await updateDoc(doc(db, "requests", reqId), { lost_reason: reason, lost_reason_other: otherText, updated_at: new Date() });
        btn.textContent = 'Saved ✓';
        setTimeout(() => { btn.textContent = old; }, 1500);
    } catch (err) {
        console.error('Could not save the reason', err);
        alert('Could not save the reason.');
        btn.textContent = old;
    } finally {
        btn.disabled = false;
    }
}

const CAKE_FLAVOR_OPTIONS = ['Not sure yet', 'Vanilla', 'Chocolate', 'Confetti', 'Red Velvet', 'Lemon', 'Marble', 'Other'];
const FILLING_FLAVOR_OPTIONS = ['Not sure yet', 'Buttercream', 'Chocolate Ganache', 'Strawberry Jam', 'Cream Cheese', 'Lemon Curd', 'None'];

function flavorSelectHtml(name, current, options) {
    const value = String(current || 'Not sure yet');
    const choices = options.includes(value) ? options : [...options, value];
    return `<select name="${name}" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
        ${choices.map(opt => `<option value="${esc(opt)}" ${opt === value ? 'selected' : ''}>${esc(opt)}</option>`).join('')}
    </select>`;
}

function renderModalBody(req, cust, isEditing) {
    const s1 = req.step1_data || {};
    const s2 = req.step2_data || {};
    const phone = cust.phone || s1.phone || '';

    // Images Helper
    let imagesHtml = '';
    const imgs = s2.inspiration_images || [];
    if (imgs.length > 0) {
        imagesHtml = `<div class="gallery-grid">`;
        imgs.forEach(url => {
            const u = safeUrl(url); if (!u) return; // only this project's Storage links are rendered
            imagesHtml += `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" class="gallery-img" alt="Inspiration photo"></a>`;
        });
        imagesHtml += `</div>`;
    } else {
        imagesHtml = `<p class="text-muted">No images uploaded.</p>`;
    }

    if (!isEditing) {
        // --- READ ONLY VIEW ---
        return `
        <div class="modal-hero">
            <div class="hero-left">
                <span class="hero-id">#${esc(req.id)}</span>
                <span class="hero-status status-${esc(req.status)}">${esc(req.status)}</span>
            </div>
            <div class="hero-right">
                <span class="hero-date">${req.created_at ? new Date(req.created_at.seconds * 1000).toLocaleDateString() : 'N/A'}</span>
            </div>
        </div>

        <div class="modal-grid">
            <!-- Customer Card -->
            <div class="modal-card">
                <div class="modal-card-header">
                    <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"></path></svg>
                    CUSTOMER
                </div>
                <div class="modal-card-body">
                    <div class="info-group">
                        <label>Name</label>
                        <div class="info-value text-lg">${esc(cust.name || 'Unknown')}${hasReviewTag(cust) ? ' ' + reviewBadgeHtml() : ''}</div>
                    </div>
                    ${reviewThankYouHtml(cust)}
                    ${req.customer_id ? `<div class="info-group">${reviewToggleHtml(req.customer_id, hasReviewTag(cust))}</div>` : ''}
                    <div class="info-group">
                        <label>Email</label>
                        <div class="info-value"><a href="mailto:${esc(cust.email || '')}">${esc(cust.email || '-')}</a></div>
                    </div>
                    <div class="info-group">
                        <label>Phone</label>
                        <div class="info-value">${phone ? `📞 <a href="tel:${esc(phone)}">${esc(phone)}</a>` : '-'}</div>
                    </div>
                    ${s2.hear_about_us ? `
                    <div class="info-group" style="margin-top:0.5rem; border-top:1px dashed #eee; padding-top:0.5rem;">
                        <label>Source</label>
                        <div class="info-value text-sm text-gray-600">${esc(s2.hear_about_us)}</div>
                    </div>` : ''}
                    ${customerNotesHtml(req, cust)}
                </div>
            </div>

            <!-- Event Card -->
            <div class="modal-card">
                <div class="modal-card-header">
                    <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"></path></svg>
                    EVENT SPECS
                </div>
                <div class="modal-card-body">
                    <div class="info-group">
                        <label>Date & Type</label>
                        <div class="info-value text-lg">${esc(s1.event_date || 'TBD')} <span class="text-muted">·</span> ${esc(s1.category || 'General')}</div>
                    </div>
                    <div class="info-group">
                        <label>Quantity</label>
                        <div class="info-value">${esc(s1.quantity_value || '-')}</div>
                    </div>
                    ${Array.isArray(s2.add_ons) && s2.add_ons.length > 0 ? `
                    <div class="info-group" style="padding-top:0.5rem; margin-top:0.5rem; border-top:1px dashed #eee;">
                         <label>➕ Add-ons</label>
                         <div class="info-value">
                            ${s2.add_ons.map(a => `<div>• <strong>${esc(a?.type)}</strong>: ${esc(a?.qty)}</div>`).join('')}
                         </div>
                    </div>` : ''}
                    ${s2.allergies === 'yes' ? `
                    <div class="info-group">
                         <label style="color:#dc2626; font-weight:bold;">⚠️ ALLERGIES</label>
                         <div class="info-value" style="color:#dc2626; font-weight:bold;">${esc(s2.allergy_details || 'Yes')}</div>
                    </div>` : ''}
                    <div class="info-group">
                        <label>Fulfillment</label>
                        <div class="info-value">${esc(s1.fulfillment || '-')} ${s1.delivery_zip ? '(' + esc(s1.delivery_zip) + ')' : ''}</div>
                    </div>
                    ${s1.pickup_window && s1.pickup_window !== 'Not sure yet' ? `
                    <div class="info-group">
                        <label>⏰ Pickup/Delivery Window</label>
                        <div class="info-value">${esc(s1.pickup_window)}</div>
                    </div>` : ''}
                    ${s1.rush_flag ? '<div class="rush-badge">⚠️ RUSH ORDER</div>' : ''}
                    
                    ${req.quote_pdf_url ? `
                    <div style="margin-top: 1rem; padding-top: 1rem; border-top: 1px solid #eee;">
                        <label>Quote Status</label>
                        <div style="display:flex; flex-direction:column; gap:0.25rem;">
                            <a href="${safeUrl(req.quote_pdf_url) || '#'}" target="_blank" rel="noopener"${!safeUrl(req.quote_pdf_url) && legacyQuotePath(req.quote_pdf_url) ? ` data-action="open-legacy-quote-pdf" data-id="${esc(req.id)}"` : ''} class="text-blue-600 hover:underline" style="display:flex; align-items:center; gap:0.25rem;">
                                <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path></svg>
                                View PDF
                            </a>
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                ${req.quote_last_sent ? `<div class="text-xs text-gray-500">Sent: ${new Date(req.quote_last_sent.seconds * 1000).toLocaleDateString()}</div>` : '<div class="text-xs text-orange-500">Not sent yet</div>'}
                                <button type="button" data-action="resend-quote" data-id="${esc(req.id)}" class="text-xs text-blue-600 hover:underline border border-blue-200 rounded px-2 py-0.5 bg-blue-50">Resend</button>
                            </div>
                            ${req.quote_total ? `<div class="text-xs font-semibold">Total: $${parseFloat(req.quote_total).toFixed(2)}</div>` : ''}
                        </div>
                    </div>` : ''}
                </div>
            </div>

            <!-- Design Details (Full Width) -->
            <div class="modal-card full-width">
                <div class="modal-card-header">
                    <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"></path></svg>
                    DESIGN & INSPO
                </div>
                <div class="modal-card-body" style="display: flex; gap: 1.5rem;">
                    <!-- Left: Specs & Notes -->
                    <div style="flex: 3;">
                        <div class="design-grid" style="margin-bottom: 1rem;">
                            <div class="info-group">
                                <label>Theme</label>
                                <div class="info-value">${esc(s2.theme_keywords || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>Colors</label>
                                <div class="info-value">${esc(s2.colors || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>Occasion</label>
                                <div class="info-value">${esc(s2.occasion || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>Budget</label>
                                <div class="info-value">${esc(s2.budget_range || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>Complexity</label>
                                <div class="info-value">${esc(s2.complexity || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>🎂 Cake Flavor</label>
                                <div class="info-value">${esc(s2.cake_flavor || '-')}</div>
                            </div>
                            <div class="info-group">
                                <label>🍰 Filling</label>
                                <div class="info-value">${esc(s2.filling_flavor || '-')}</div>
                            </div>
                        </div>
                        <div class="info-group">
                            <label>Notes</label>
                            <div class="notes-box" style="max-height: 80px; overflow-y: auto; white-space: pre-wrap;">${esc(s2.notes || 'No notes provided.')}</div>
                        </div>
                    </div>
                    
                    <!-- Right: Photos -->
                    <div style="flex: 2; border-left: 1px solid rgba(0,0,0,0.05); padding-left: 1.5rem; display: flex; flex-direction: column;">
                        <label>Inspiration Photos</label>
                        <div style="flex: 1; min-height: 0;">
                            ${imagesHtml}
                        </div>
                    </div>
                </div>
            </div>
            ${paymentsCardHtml(req)}
            ${lostReasonCardHtml(req)}
        </div>
        `;
    } else {
        // --- EDIT VIEW ---

        // Parse Add-ons for Edit Form
        const addons = Array.isArray(s2.add_ons) ? s2.add_ons : [];
        const hearAbout = String(s2.hear_about_us || '');
        const cookies = addons.find(a => a && a.type === 'Cookies');
        const cupcakes = addons.find(a => a && a.type === 'Cupcakes');
        const cake = addons.find(a => a && a.type === 'Cake');

        return `
        <div class="modal-hero">
            <div class="hero-left">
                <span class="hero-id">#${esc(req.id)}</span>
                <span class="hero-status status-${esc(req.status)}">${esc(req.status)}</span>
            </div>
            <div class="hero-right">
                <span class="text-sm font-bold text-blue-600 bg-blue-100 px-2 py-1 rounded">EDITING MODE</span>
            </div>
        </div>

        <form id="edit-request-form" class="modal-grid">
            <!-- Customer (Linked Read Only) -->
            <div class="modal-card">
                 <div class="modal-card-header">CUSTOMER</div>
                 <div class="modal-card-body">
                      <p><strong>${esc(cust.name || 'Unknown')}</strong>${hasReviewTag(cust) ? ' ' + reviewBadgeHtml() : ''}</p>
                      ${reviewThankYouHtml(cust)}
                      ${req.customer_id ? `<div style="margin-top:0.5rem;">${reviewToggleHtml(req.customer_id, hasReviewTag(cust))}</div>` : ''}
                      <div class="form-group" style="margin-top:0.5rem;">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Phone</label>
                         <input type="tel" name="edit_phone" value="${esc(phone)}" placeholder="(555) 123-4567" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                      </div>
                      <p class="text-sm text-gray-500" style="margin-top:0.25rem;">Edit other customer details via Customers tab.</p>
                 </div>
            </div>

            <!-- Event Specs Edit -->
            <div class="modal-card">
                 <div class="modal-card-header">EVENT SPECS</div>
                 <div class="modal-card-body" style="gap: 1rem; display: flex; flex-direction: column;">
                      
                      <div class="form-group">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Category</label>
                         <select name="category" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                             <option value="Cakes" ${(s1.category === 'Cakes' || s1.category === 'cakes' || s1.category === 'Custom Cake') ? 'selected' : ''}>Cakes</option>
                             <option value="Cupcakes" ${(s1.category === 'Cupcakes' || s1.category === 'cupcakes') ? 'selected' : ''}>Cupcakes</option>
                             <option value="Cookies" ${(s1.category === 'Cookies' || s1.category === 'cookies') ? 'selected' : ''}>Cookies</option>
                             <option value="Other" ${(s1.category !== 'Cakes' && s1.category !== 'cakes' && s1.category !== 'Custom Cake' && s1.category !== 'Cupcakes' && s1.category !== 'cupcakes' && s1.category !== 'Cookies' && s1.category !== 'cookies') ? 'selected' : ''}>Other</option>
                         </select>
                      </div>

                      <div class="form-group">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Event Date</label>
                         <input type="date" name="event_date" value="${esc(s1.event_date || '')}" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                      </div>

                      <div class="form-group">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Quantity / Size</label>
                         <input type="text" name="quantity_value" value="${esc(s1.quantity_value || '')}" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                      </div>
                      
                      <!-- Add-ons Edit -->
                      <div class="form-group" style="padding-top:0.5rem; margin-top:0.5rem; border-top:1px dashed #eee;">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:8px;">➕ Add-ons</label>
                         
                         <div style="display:grid; grid-template-columns: 24px 100px 1fr; gap: 8px; align-items:center; margin-bottom:8px;">
                             <input type="checkbox" name="ao_cookies_check" ${cookies ? 'checked' : ''} style="width:18px; height:18px;">
                             <label style="margin:0;">Cookies</label>
                             <input type="text" name="ao_cookies_qty" value="${esc(cookies ? cookies.qty : '')}" placeholder="Qty (Dozens)" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                         </div>

                         <div style="display:grid; grid-template-columns: 24px 100px 1fr; gap: 8px; align-items:center; margin-bottom:8px;">
                             <input type="checkbox" name="ao_cupcakes_check" ${cupcakes ? 'checked' : ''} style="width:18px; height:18px;">
                             <label style="margin:0;">Cupcakes</label>
                             <input type="text" name="ao_cupcakes_qty" value="${esc(cupcakes ? cupcakes.qty : '')}" placeholder="Qty (Dozens)" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                         </div>

                         <div style="display:grid; grid-template-columns: 24px 100px 1fr; gap: 8px; align-items:center;">
                             <input type="checkbox" name="ao_cake_check" ${cake ? 'checked' : ''} style="width:18px; height:18px;">
                             <label style="margin:0;">Cake</label>
                             <input type="text" name="ao_cake_qty" value="${esc(cake ? cake.qty : '')}" placeholder="Size/Details" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                         </div>
                      </div>

                      <div class="form-group">
                         <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Fulfillment</label>
                         <div style="display:flex; gap:0.5rem;">
                            <select name="fulfillment" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                                <option value="Pickup" ${s1.fulfillment === 'Pickup' ? 'selected' : ''}>Pickup</option>
                                <option value="Delivery" ${s1.fulfillment === 'Delivery' ? 'selected' : ''}>Delivery</option>
                            </select>
                            <input type="text" name="delivery_zip" value="${esc(s1.delivery_zip || '')}" placeholder="Zip Code" style="width:80px; padding:6px; border:1px solid #ccc; border-radius:4px;">
                         </div>
                      </div>

                      <div style="margin-top:0.5rem;">
                         <label style="display:inline-flex; align-items:center;">
                            <input type="checkbox" name="rush_flag" ${s1.rush_flag ? 'checked' : ''}>
                            <span style="font-size:0.9rem; margin-left:6px; font-weight:600; color:#dc2626;">Rush Order</span>
                         </label>
                      </div>
                 </div>
            </div>

            <!-- Design Edit -->
            <div class="modal-card full-width">
                 <div class="modal-card-header">DESIGN DETAILS</div>
                 <div class="modal-card-body">
                      
                      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom:1rem;">
                           <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Theme / Keywords</label>
                               <input type="text" name="theme_keywords" value="${esc(s2.theme_keywords || '')}" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                           </div>
                            <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Colors</label>
                               <input type="text" name="colors" value="${esc(s2.colors || '')}" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                           </div>
                            <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Occasion</label>
                               <select name="occasion" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                                    <option value="">Select...</option>
                                    <option value="birthday" ${s2.occasion === 'birthday' ? 'selected' : ''}>Birthday</option>
                                    <option value="shower" ${s2.occasion === 'shower' ? 'selected' : ''}>Baby/Bridal Shower</option>
                                    <option value="wedding" ${s2.occasion === 'wedding' ? 'selected' : ''}>Wedding</option>
                                    <option value="corporate" ${s2.occasion === 'corporate' ? 'selected' : ''}>Corporate</option>
                                    <option value="other" ${s2.occasion === 'other' ? 'selected' : ''}>Other</option>
                               </select>
                           </div>
                            <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Budget Range</label>
                               <select name="budget_range" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                                    <option value="">Unsure / Flexible</option>
                                    <option value="under75" ${s2.budget_range === 'under75' ? 'selected' : ''}>Under $75</option>
                                    <option value="75-150" ${s2.budget_range === '75-150' ? 'selected' : ''}>$75 - $150</option>
                                    <option value="150-300" ${s2.budget_range === '150-300' ? 'selected' : ''}>$150 - $300</option>
                                    <option value="300+" ${s2.budget_range === '300+' ? 'selected' : ''}>$300+</option>
                               </select>
                           </div>
                           <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Complexity</label>
                               <select name="complexity" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                                    <option value="">No preference</option>
                                    <option value="simple" ${s2.complexity === 'simple' ? 'selected' : ''}>Simple</option>
                                    <option value="standard" ${s2.complexity === 'standard' ? 'selected' : ''}>Standard</option>
                                    <option value="detailed" ${s2.complexity === 'detailed' ? 'selected' : ''}>Detailed</option>
                               </select>
                           </div>
                           <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Cake Flavor</label>
                               ${flavorSelectHtml('cake_flavor', s2.cake_flavor, CAKE_FLAVOR_OPTIONS)}
                           </div>
                           <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Filling</label>
                               ${flavorSelectHtml('filling_flavor', s2.filling_flavor, FILLING_FLAVOR_OPTIONS)}
                           </div>

                      </div>

                      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-bottom:1rem;">
                            <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Source</label>
                               <select name="hear_about_us" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                                    <option value="">Select...</option>
                                    <option value="Google Search" ${hearAbout.includes('Google') ? 'selected' : ''}>Google Search</option>
                                    <option value="Social Media (Instagram/Facebook)" ${hearAbout.includes('Social') ? 'selected' : ''}>Social Media</option>
                                    <option value="Friend/Family Referral" ${hearAbout.includes('Referral') ? 'selected' : ''}>Friend/Family Referral</option>
                                    <option value="Returning Customer" ${hearAbout.includes('Returning') ? 'selected' : ''}>Returning Customer</option>
                                    <option value="Other" ${hearAbout.includes('Other') ? 'selected' : ''}>Other</option>
                               </select>
                           </div>
                           <div class="form-group">
                               <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px; color:#dc2626;">Allergies (Details)</label>
                               <input type="text" name="allergy_details" value="${esc(s2.allergy_details || '')}" placeholder="Leave empty if None" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">
                           </div>
                      </div>

                      <div class="form-group">
                           <label style="display:block; font-size:0.85rem; font-weight:500; margin-bottom:4px;">Notes</label>
                           <textarea name="notes" rows="3" style="width:100%; padding:6px; border:1px solid #ccc; border-radius:4px;">${esc(s2.notes || '')}</textarea>
                      </div>
                      
                      <div class="form-group" style="margin-top:1rem; padding-top:1rem; border-top:1px solid #eee;">
                         <label class="text-sm font-medium">📷 Add New Inspiration Images</label>
                         <input type="file" id="edit-req-upload" multiple accept="image/*" style="margin-top:4px;">
                         <p class="text-xs text-muted" style="margin-top:4px;">These will be added to the existing images.</p>
                      </div>
                      
                      <div style="margin-top:1rem;">
                         <label class="text-sm font-medium">Existing Images</label>
                         <div class="gallery-grid" style="margin-top:0.5rem;">
                            ${(s2.inspiration_images || []).map((url, idx) => `
                                <div style="position:relative; display:inline-block;">
                                    <img src="${safeUrl(url) || IMG_PLACEHOLDER}" class="gallery-img" alt="Inspiration photo" style="max-height:100px; width:auto; border-radius:4px; border:1px solid #ddd;">
                                    <button type="button" class="btn-delete-img" data-idx="${idx}" style="position:absolute; top:-8px; right:-8px; background:red; color:white; border:none; border-radius:50%; width:20px; height:20px; font-size:12px; cursor:pointer; display:flex; align-items:center; justify-content:center;">&times;</button>
                                </div>
                            `).join('')}
                            ${(!s2.inspiration_images || s2.inspiration_images.length === 0) ? '<p class="text-muted text-sm">No images.</p>' : ''}
                         </div>
                         <input type="hidden" name="deleted_images_indices" id="deleted-images-indices" value="">
                      </div>
                 </div>
            </div>
        </form>
        `;
    }
}

// Helper to handle image deletion in UI
document.addEventListener('click', (e) => {
    if (e.target.classList.contains('btn-delete-img')) {
        if (!confirm("Are you sure you want to delete this image? This cannot be undone once saved.")) {
            return;
        }
        const idx = e.target.getAttribute('data-idx');
        const hiddenInput = document.getElementById('deleted-images-indices');
        if (hiddenInput) {
            const currentDeleted = hiddenInput.value ? hiddenInput.value.split(',') : [];
            currentDeleted.push(idx);
            hiddenInput.value = currentDeleted.join(',');
            // Visually hide
            e.target.parentElement.style.display = 'none';
        }
    }
});

function updateModalFooter(req) { // No changes needed
    const footer = els.modal.querySelector('.modal-footer');
    if (!footer) return;

    footer.innerHTML = ''; // Rebuild

    // Left Side: Delete or Cancel
    const leftDiv = document.createElement('div');
    leftDiv.style.marginRight = 'auto'; // push others to right
    footer.appendChild(leftDiv);

    if (isEditMode) {
        // CANCEL Button
        const btnCancel = document.createElement('button');
        btnCancel.className = 'btn-text';
        btnCancel.textContent = 'Cancel Edit';
        btnCancel.onclick = () => {
            isEditMode = false;
            renderModal();
        };
        leftDiv.appendChild(btnCancel);

    } else {
        // DELETE Button (Existing logic)
        const delBtn = document.createElement('button');
        delBtn.className = 'btn-sm btn-delete-request';
        delBtn.style.color = '#dc2626'; // Text color instead of heavy background
        delBtn.style.background = 'none';
        delBtn.style.border = 'none';
        delBtn.textContent = 'Delete Request';
        delBtn.type = 'button';
        delBtn.onclick = async (e) => {
            if (e) e.preventDefault();
            if (confirm('Are you sure you want to PERMANENTLY delete this request? This cannot be undone.')) {
                try {
                    // 1. Delete associated images from Storage
                    const images = req.step2_data?.inspiration_images || [];
                    if (images.length > 0) {
                        console.log(`Deleting ${images.length} images for request ${req.id}...`);
                        const deletePromises = images.map(url => {
                            try {
                                const fileRef = ref(storage, url);
                                return deleteObject(fileRef).catch(err => {
                                    console.warn(`Failed to delete image ${url}:`, err);
                                });
                            } catch (err) {
                                console.warn(`Invalid URL for deletion ${url}:`, err);
                                return Promise.resolve();
                            }
                        });
                        await Promise.all(deletePromises);
                    }

                    // 2. Delete Firestore Document
                    await deleteDoc(doc(db, "requests", req.id));

                    // 3. Delete associated orders and payments (Milestone 23)
                    const relatedOrders = orders.filter(o => o.request_id === req.id || o.id === req.id);
                    for (const o of relatedOrders) {
                        try {
                            await deleteOrderAndPayments(o.id);
                        } catch (e) {
                            console.warn("Could not delete associated order:", o.id, e);
                        }
                    }

                    els.modal.classList.add('hidden');
                    alert("Request and associated images deleted successfully.");
                } catch (err) {
                    console.error("Error deleting:", err);
                    alert("Failed to delete request. See console for details.");
                }
            }
        };
        leftDiv.appendChild(delBtn);
    }

    // Right Side: Actions
    const rightDiv = document.createElement('div');
    rightDiv.style.display = 'flex';
    rightDiv.style.flexWrap = 'wrap';
    rightDiv.style.justifyContent = 'flex-end';
    rightDiv.style.gap = '8px';
    footer.appendChild(rightDiv);

    if (isEditMode) {
        // SAVE Button
        const btnSave = document.createElement('button');
        btnSave.className = 'btn-primary';
        btnSave.textContent = 'Save Changes';
        btnSave.onclick = saveRequestDetails;
        rightDiv.appendChild(btnSave);

    } else {
        // VIEW MODE Buttons
        // 1. Edit Details Button
        const btnEdit = document.createElement('button');
        btnEdit.className = 'btn-secondary';
        btnEdit.textContent = 'Edit Details';
        btnEdit.onclick = () => {
            isEditMode = true;
            renderModal();
        };
        rightDiv.appendChild(btnEdit);

        // 1.5 Void Order & Record Payment (Milestone 23)
        const linkedOrder = orders.find(o => o.request_id === req.id || o.id === req.id);
        if (linkedOrder) {
            if (linkedOrder.status !== 'VOIDED') {
                const btnPayment = document.createElement('button');
                btnPayment.type = 'button';
                btnPayment.className = 'btn-primary';
                btnPayment.style.cssText = 'background:#3b82f6; border-color:#3b82f6;';
                btnPayment.innerText = 'Record Payment';
                btnPayment.onclick = () => {
                    openPaymentModal(linkedOrder.id);
                };
                rightDiv.appendChild(btnPayment);

                const btnRefund = document.createElement('button');
                btnRefund.type = 'button';
                btnRefund.className = 'btn-primary';
                btnRefund.style.cssText = 'background:#d97706; border-color:#d97706;';
                btnRefund.innerText = 'Record Refund';
                btnRefund.title = 'Return part of what was collected. Does not cancel the order or increase the balance due.';
                btnRefund.onclick = () => {
                    openRefundModal(linkedOrder.id);
                };
                rightDiv.appendChild(btnRefund);

                const btnVoid = document.createElement('button');
                btnVoid.type = 'button';
                btnVoid.className = 'btn-secondary';
                btnVoid.style.cssText = 'background:#fee2e2; color:#b91c1c; border-color:#fca5a5;';
                btnVoid.innerText = 'Void Order';
                btnVoid.title = 'Cancel the whole order and remove it from revenue.';
                btnVoid.onclick = async () => {
                    if (confirm('Void this order? The whole order will be cancelled and removed from revenue. To return only part of what the customer paid, use Record Refund instead.')) {
                        try {
                            const orderRef = doc(db, 'orders', linkedOrder.id);
                            await updateDoc(orderRef, { status: 'VOIDED' });
                            alert("Order has been voided.");
                            renderModal(); // re-render
                        } catch(e) {
                            alert("Error voiding: " + e.message);
                        }
                    }
                };
                rightDiv.appendChild(btnVoid);
            }
        } else {
            // 2. Record Deposit / Init Order (Fallback if no order exists)
            // Shows up regardless of status so legacy/dragged requests can be initialized into the Ledger
            const btnDeposit = document.createElement('button');
            btnDeposit.className = 'btn-secondary';
            btnDeposit.innerText = 'Record Deposit / Init Order';
            btnDeposit.onclick = () => openDepositModal(req);
            rightDiv.appendChild(btnDeposit);
        }

        // 3. Create Quote
        const btnQuote = document.createElement('button');
        btnQuote.className = 'btn-primary';
        btnQuote.innerText = 'Create Quote';
        btnQuote.onclick = () => {
            els.modal.classList.add('hidden');
            openQuoteModal(req.id);
        };
        rightDiv.appendChild(btnQuote);
    }
}

async function saveRequestDetails() {
    if (!currentModalRequestId) return;
    const form = document.getElementById('edit-request-form');
    if (!form) return;

    const btn = els.modal.querySelector('.btn-primary'); // Save button
    const oldText = btn.textContent;
    btn.textContent = 'Saving...';
    btn.disabled = true;

    try {
        // Gather data
        const formData = new FormData(form);

        // Image Upload Logic
        const fileInput = document.getElementById('edit-req-upload');
        let newImageUrls = [];

        if (fileInput && fileInput.files.length > 0) {
            btn.textContent = 'Uploading...';
            // Need requestId for path
            for (let i = 0; i < fileInput.files.length; i++) {
                const file = await toUploadablePhoto(fileInput.files[i]);
                const filePath = `requests/${currentModalRequestId}/${Date.now()}_${file.name}`;
                const storageRef = ref(storage, filePath);
                const snapshot = await uploadBytes(storageRef, file);
                const downloadURL = await getDownloadURL(snapshot.ref);
                newImageUrls.push(downloadURL);
            }
        }

        // Get existing images from local request state
        const currentReq = requests.find(r => r.id === currentModalRequestId);
        let existingImages = currentReq?.step2_data?.inspiration_images || [];

        // Filter out deleted images
        const deletedIndicesInput = document.getElementById('deleted-images-indices');
        if (deletedIndicesInput && deletedIndicesInput.value) {
            const indicesToDelete = deletedIndicesInput.value.split(',').map(Number);

            // PERMANENT STORAGE DELETION
            const imagesToDelete = existingImages.filter((_, index) => indicesToDelete.includes(index));
            for (const imageUrl of imagesToDelete) {
                try {
                    // Create a reference from the HTTPS URL
                    // Note: ref(storage, url) works with HTTPS URLs in simpler SDK versions,
                    // but sometimes requires parsing. Let's try direct ref from URL.
                    const fileRef = ref(storage, imageUrl);
                    await deleteObject(fileRef);
                    console.log("Deleted from storage:", imageUrl);
                } catch (err) {
                    console.warn("Could not delete image from storage (might stay orphaned):", imageUrl, err);
                }
            }

            existingImages = existingImages.filter((_, index) => !indicesToDelete.includes(index));
        }

        const finalImages = [...existingImages, ...newImageUrls];

        // Add-ons Logic
        const addOns = [];
        if (formData.get('ao_cookies_check')) {
            addOns.push({ type: 'Cookies', qty: formData.get('ao_cookies_qty') || '2 dozen' });
        }
        if (formData.get('ao_cupcakes_check')) {
            addOns.push({ type: 'Cupcakes', qty: formData.get('ao_cupcakes_qty') || '2 dozen' });
        }
        if (formData.get('ao_cake_check')) {
            addOns.push({ type: 'Cake', qty: formData.get('ao_cake_qty') || 'See notes' });
        }

        const updates = {
            'step1_data.category': formData.get('category'),
            'step1_data.event_date': formData.get('event_date'),
            'step1_data.quantity_value': formData.get('quantity_value'),
            'step1_data.phone': formData.get('edit_phone') || '',
            'step1_data.fulfillment': formData.get('fulfillment'),
            'step1_data.delivery_zip': formData.get('delivery_zip'),
            'step1_data.rush_flag': formData.get('rush_flag') === 'on',

            'step2_data.theme_keywords': formData.get('theme_keywords'),
            'step2_data.colors': formData.get('colors'),
            'step2_data.occasion': formData.get('occasion'),
            'step2_data.budget_range': formData.get('budget_range'),
            'step2_data.complexity': formData.get('complexity'),
            'step2_data.cake_flavor': formData.get('cake_flavor') || 'Not sure yet',
            'step2_data.filling_flavor': formData.get('filling_flavor') || 'Not sure yet',

            'step2_data.hear_about_us': formData.get('hear_about_us'),
            'step2_data.allergy_details': formData.get('allergy_details'),
            'step2_data.allergies': formData.get('allergy_details') ? 'yes' : 'no', // Derive yes/no
            'step2_data.notes': formData.get('notes'),

            'step2_data.add_ons': addOns,
            'step2_data.inspiration_images': finalImages,

            updated_at: new Date()
        };

        btn.textContent = 'Saving Doc...';
        await updateDoc(doc(db, "requests", currentModalRequestId), updates);

        // Also update customer phone if changed
        const editedPhone = formData.get('edit_phone') || '';
        const currentReqForCust = requests.find(r => r.id === currentModalRequestId);
        if (editedPhone && currentReqForCust?.customer_id) {
            await setDoc(doc(db, "customers", currentReqForCust.customer_id), {
                phone: editedPhone
            }, { merge: true });
            if (customers[currentReqForCust.customer_id]) {
                customers[currentReqForCust.customer_id].phone = editedPhone;
            }
        }

        // Success
        isEditMode = false;

        // Manually update local 'requests' object for immediate feedback
        const reqIndex = requests.findIndex(r => r.id === currentModalRequestId);
        if (reqIndex !== -1) {
            const req = requests[reqIndex];
            if (!req.step1_data) req.step1_data = {};
            if (!req.step2_data) req.step2_data = {};

            // Apply updates to local object (flattens dot notation)
            req.step1_data.category = updates['step1_data.category'];
            req.step1_data.event_date = updates['step1_data.event_date'];
            req.step1_data.quantity_value = updates['step1_data.quantity_value'];
            req.step1_data.phone = updates['step1_data.phone'];
            req.step1_data.fulfillment = updates['step1_data.fulfillment'];
            req.step1_data.delivery_zip = updates['step1_data.delivery_zip'];
            req.step1_data.rush_flag = updates['step1_data.rush_flag'];

            req.step2_data.theme_keywords = updates['step2_data.theme_keywords'];
            req.step2_data.colors = updates['step2_data.colors'];
            req.step2_data.occasion = updates['step2_data.occasion'];
            req.step2_data.budget_range = updates['step2_data.budget_range'];
            req.step2_data.complexity = updates['step2_data.complexity']; // Added
            req.step2_data.cake_flavor = updates['step2_data.cake_flavor'];
            req.step2_data.filling_flavor = updates['step2_data.filling_flavor'];
            req.step2_data.notes = updates['step2_data.notes'];
            req.step2_data.add_ons = updates['step2_data.add_ons']; // Added
            req.step2_data.inspiration_images = updates['step2_data.inspiration_images']; // Added
            req.step2_data.hear_about_us = updates['step2_data.hear_about_us']; // Added missing

            // Allergies
            req.step2_data.allergy_details = updates['step2_data.allergy_details'];
            req.step2_data.allergies = updates['step2_data.allergies'];
        }

        renderModal(); // Re-render with (optimistically) updated data

    } catch (e) {
        console.error("Error updating request:", e);
        alert("Failed to save changes: " + e.message);
        btn.textContent = oldText;
        btn.disabled = false;
    }
}

els.closeModalBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        els.modal.classList.add('hidden');
        els.quoteModal.classList.add('hidden');
        if (els.customerModal) els.customerModal.classList.add('hidden');
        if (els.newReqModal) els.newReqModal.classList.add('hidden'); // Fix 1: Close new modal
    });
});

// Utils
function chunkArray(array, size) {
    const result = [];
    for (let i = 0; i < array.length; i += size) {
        result.push(array.slice(i, i + size));
    }
    return result;
}

// --- QUOTE ENGINE LOGIC ---

// Globals for image attachments
let currentQuoteAttachmentFiles = [];
let currentQuoteAttachmentUrls = [];

function initQuoteLogic() {
    if (els.btnAddItem) els.btnAddItem.addEventListener('click', addQuoteItem);

    if (els.quoteDelivery) els.quoteDelivery.addEventListener('input', updateQuoteTotals);
    if (els.quoteRush) els.quoteRush.addEventListener('input', updateQuoteTotals);

    if (els.btnGeneratePdf) els.btnGeneratePdf.addEventListener('click', generatePDF);
    if (els.btnSendEmail) els.btnSendEmail.addEventListener('click', sendEmail);
    
    // Intake Summary Panel Toggle
    if (els.quoteIntakeToggle && els.quoteIntakeBody) {
        els.quoteIntakeToggle.addEventListener('click', () => {
            const isCollapsed = els.quoteIntakeBody.classList.toggle('collapsed');
            const span = els.quoteIntakeToggle.querySelector('span');
            if (isCollapsed) {
                span.textContent = '► View Request Details';
            } else {
                span.textContent = '▼ Hide Details';
            }
        });
    }

    // Attachments File Input
    if (els.quoteAttachmentInput) {
        els.quoteAttachmentInput.addEventListener('change', handleAttachmentSelection);
    }
}

// Global Helper for inline onclick (since this is a module)
window.resendQuote = (requestId) => {
    els.modal.classList.add('hidden'); // Close detail modal
    openQuoteModal(requestId);
};

function openQuoteModal(requestId) {
    const req = requests.find(r => r.id === requestId);
    if (!req) return;

    currentQuoteRequest = req;
    currentQuoteItems = [];
    currentQuoteAttachmentFiles = [];
    currentQuoteAttachmentUrls = [];

    // Reset UI
    els.quoteCustName.textContent = customers[req.customer_id]?.name || 'Unknown';
    els.quoteReqId.textContent = '#' + req.id.slice(0, 6);
    els.quoteItemsBody.innerHTML = '';
    els.quoteDelivery.value = 0;
    els.quoteRush.value = 0;
    els.quoteResult.classList.add('hidden');
    els.btnSendEmail.disabled = true;
    els.btnSendEmail.style.opacity = '0.5';
    
    // Reset Intake Panel visibility to expanded
    if (els.quoteIntakeBody) {
        els.quoteIntakeBody.classList.remove('collapsed');
        els.quoteIntakeToggle.querySelector('span').textContent = '▼ Hide Details';
    }
    
    // Reset Attachment Input
    if (els.quoteAttachmentInput) els.quoteAttachmentInput.value = '';
    if (els.quoteAttachmentPreviews) els.quoteAttachmentPreviews.innerHTML = '';

    // Populate Intake Summary Panel
    populateIntakeSummary(req);

    // Check if Quote already exists
    // only a link into this project's Storage is ever used as the quote PDF (audit Phase 2)
    const storedPdfUrl = safeUrl(req.quote_pdf_url) ? String(req.quote_pdf_url) : '';
    if (storedPdfUrl) {
        els.quotePdfLink.href = storedPdfUrl;
        els.btnSendEmail.dataset.pdfUrl = storedPdfUrl;
        els.quoteResult.classList.remove('hidden');
        els.btnSendEmail.disabled = false;
        els.btnSendEmail.style.opacity = '1';
        els.btnGeneratePdf.textContent = 'Regenerate PDF';
    } else {
        els.btnGeneratePdf.textContent = 'Generate Quote PDF';
        if (legacyQuotePath(req.quote_pdf_url)) {
            // old quote: fetch its link from Storage, then show it like a new one
            resolveQuotePdfUrl(req).then(url => {
                if (!url || currentQuoteRequest !== req) return;
                els.quotePdfLink.href = url;
                els.btnSendEmail.dataset.pdfUrl = url;
                els.quoteResult.classList.remove('hidden');
                els.btnSendEmail.disabled = false;
                els.btnSendEmail.style.opacity = '1';
                els.btnGeneratePdf.textContent = 'Regenerate PDF';
            }).catch(err => console.error('Could not load the old quote PDF link', err));
        }
    }

    if (document.getElementById('quote-email-message')) {
        const custName = customers[req.customer_id]?.name || 'Valued Customer';
        // Fix off-by-one error: Parse YYYY-MM-DD manually to avoid UTC conversion shift
        let dueDate = 'TBD';
        if (req.step1_data?.event_date) {
            const [y, m, d] = req.step1_data.event_date.split('-');
            dueDate = `${m}/${d}/${y}`;
        }

        document.getElementById('quote-email-message').value = `Hi ${custName},

Thank you for your patience as I put together an estimate for you. Attached is a PDF of your order request, which is valid for 14 days. After this period, prices may be subject to change based on ingredient costs and availability.

Look over the estimate and let me know if there’s anything you’d like to change. If you’re content with everything, at least 50% is due up front to confirm your order and officially secure a spot on my calendar. The remaining will be due upon pick up on ${dueDate}. 

Thank you for considering me and my small business! I appreciate it more than you’ll ever know.

Kristen
Baked By Bostik`;
    }

    // Add default item from request
    if (req.step1_data) {
        currentQuoteItems.push({
            name: `${req.step1_data.category} (${req.step1_data.quantity_value}) - ${req.step1_data.fulfillment}`,
            qty: 1,
            price: 0
        });
    }

    renderQuoteItems();
    els.quoteModal.classList.remove('hidden');
}

function addQuoteItem() {
    currentQuoteItems.push({ name: '', qty: 1, price: 0 });
    renderQuoteItems();
}

function renderQuoteItems() {
    els.quoteItemsBody.innerHTML = '';

    currentQuoteItems.forEach((item, index) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="padding:0.5rem;"><input type="text" class="q-name" value="${esc(item.name)}" placeholder="Item Description" style="width:100%; padding:0.5rem; border:1px solid #e5e7eb; border-radius:4px;"></td>
            <td style="padding:0.5rem;"><input type="number" class="q-qty" value="${esc(item.qty)}" min="0.5" step="0.5" style="width:100%; padding:0.5rem; border:1px solid #e5e7eb; border-radius:4px;"></td>
            <td style="padding:0.5rem;"><input type="number" class="q-price" value="${esc(item.price)}" min="0" step="0.01" style="width:100%; padding:0.5rem; border:1px solid #e5e7eb; border-radius:4px;"></td>
            <td style="padding:0.5rem; text-align:right;" class="q-row-total">$${(item.qty * item.price).toFixed(2)}</td>
            <td style="padding:0.5rem; text-align:center;"><button class="btn-text" style="color:red;">&times;</button></td>
        `;

        // Listeners for inputs
        const inputs = tr.querySelectorAll('input');
        const totalCell = tr.querySelector('.q-row-total');

        // Name
        inputs[0].addEventListener('input', (e) => { item.name = e.target.value; });

        // Qty
        inputs[1].addEventListener('input', (e) => {
            item.qty = Number(e.target.value);
            totalCell.textContent = '$' + (item.qty * item.price).toFixed(2);
            updateQuoteTotals();
        });

        // Price
        inputs[2].addEventListener('input', (e) => {
            item.price = Number(e.target.value);
            totalCell.textContent = '$' + (item.qty * item.price).toFixed(2);
            updateQuoteTotals();
        });

        // Delete
        tr.querySelector('button').addEventListener('click', () => {
            currentQuoteItems.splice(index, 1);
            renderQuoteItems(); // Re-render needed for delete
        });

        els.quoteItemsBody.appendChild(tr);
    });

    updateQuoteTotals();
}

function updateQuoteTotals() {
    const subtotal = currentQuoteItems.reduce((acc, item) => acc + (item.qty * item.price), 0);
    const delivery = Number(els.quoteDelivery.value) || 0;
    const rush = Number(els.quoteRush.value) || 0;
    const total = subtotal + delivery + rush;

    els.quoteSubtotal.textContent = '$' + subtotal.toFixed(2);
    els.quoteTotal.textContent = '$' + total.toFixed(2);

    return { subtotal, delivery, rush, total };
}

// Intake Summary M18
function populateIntakeSummary(req) {
    const s1 = req.step1_data || {};
    const s2 = req.step2_data || {};

    if (els.quoteIntakeDateCat) {
        els.quoteIntakeDateCat.textContent = `${s1.event_date || 'TBD'} · ${s1.category || 'General'}`;
    }
    if (els.quoteIntakeFulfillment) {
        let text = s1.fulfillment || '-';
        if (s1.pickup_window && s1.pickup_window !== 'Not sure yet') {
            text += ` (${s1.pickup_window})`;
        }
        els.quoteIntakeFulfillment.textContent = text;
    }
    if (els.quoteIntakeTheme) {
        els.quoteIntakeTheme.textContent = `${s2.theme_keywords || '-'} · ${s2.colors || '-'}`;
    }
    if (els.quoteIntakeAllergies) {
        if (s2.allergies === 'yes') {
            els.quoteIntakeAllergies.innerHTML = `<span class="allergy-highlight">${esc(s2.allergy_details || 'Yes')}</span>`;
        } else {
            els.quoteIntakeAllergies.textContent = 'None';
        }
    }
    if (els.quoteIntakeNotes) {
        els.quoteIntakeNotes.textContent = s2.notes || 'No notes provided.';
    }
    if (els.quoteIntakePhotos) {
        const imgs = s2.inspiration_images || [];
        if (imgs.length > 0) {
            let html = '<div style="display:flex; flex-wrap:wrap; gap:0.5rem;">';
            imgs.forEach(url => {
                const u = safeUrl(url); if (!u) return;
                html += `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="Inspiration photo" style="height:40px; width:auto; border-radius:4px; border:1px solid #e2e8f0; object-fit:cover;"></a>`;
            });
            html += '</div>';
            els.quoteIntakePhotos.innerHTML = html;
        } else {
            els.quoteIntakePhotos.innerHTML = '<span class="text-muted">None</span>';
        }
    }
}

// Attachments Handlers M18
function handleAttachmentSelection(e) {
    const files = Array.from(e.target.files);
    // Add to state
    currentQuoteAttachmentFiles = currentQuoteAttachmentFiles.concat(files);
    renderAttachmentPreviews();
}

// Global scope removal
window.removeQuoteAttachment = (index) => {
    currentQuoteAttachmentFiles.splice(index, 1);
    
    // We must reset the input so onchange fires if they select the exact same file again
    if (els.quoteAttachmentInput) els.quoteAttachmentInput.value = '';
    
    renderAttachmentPreviews();
};

function renderAttachmentPreviews() {
    if (!els.quoteAttachmentPreviews) return;
    els.quoteAttachmentPreviews.innerHTML = '';
    
    currentQuoteAttachmentFiles.forEach((file, index) => {
        const url = URL.createObjectURL(file);
        const container = document.createElement('div');
        container.className = 'preview-container';
        container.innerHTML = `
            <img src="${esc(url)}" alt="${esc(file.name)}">
            <button type="button" class="btn-remove-preview" data-action="remove-attachment" data-index="${index}">&times;</button>
        `;
        container.querySelector('[data-action="remove-attachment"]').addEventListener('click', () => window.removeQuoteAttachment(index));
        els.quoteAttachmentPreviews.appendChild(container);
    });
}

async function generatePDF() {
    const btn = els.btnGeneratePdf;
    const originalText = btn.textContent;
    btn.textContent = 'Generating...';
    btn.disabled = true;

    try {
        const totals = updateQuoteTotals();
        const customerName = customers[currentQuoteRequest.customer_id]?.name || 'Valued Customer';

        const projectId = firebaseConfig.authDomain ? firebaseConfig.authDomain.split('.')[0] : 'baked-by-bostik';
        const fnUrl = `https://us-central1-${projectId}.cloudfunctions.net/createQuotePDF`; // Updated to V2

        const quoteNotes = document.getElementById('quote-notes').value;

        if (!auth.currentUser) throw new Error('Not signed in');
        const idToken = await auth.currentUser.getIdToken();

        const res = await fetch(fnUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${idToken}`
            },
            body: JSON.stringify({
                requestId: currentQuoteRequest.id,
                customerName: customerName,
                items: currentQuoteItems,
                totals: totals,
                notes: quoteNotes // Added
            })
        });

        if (!res.ok) {
            const txt = await res.text();
            throw new Error("Server Error: " + txt);
        }

        const data = await res.json();

        // 1. Image Upload
        btn.textContent = 'Uploading images...';
        currentQuoteAttachmentUrls = [];
        if (currentQuoteAttachmentFiles.length > 0) {
            for (const picked of currentQuoteAttachmentFiles) {
                const file = await toUploadablePhoto(picked);
                const filePath = `quote_attachments/${currentQuoteRequest.id}/${Date.now()}_${file.name}`;
                const fileRef = ref(storage, filePath);
                const snapshot = await uploadBytes(fileRef, file);
                const downloadURL = await getDownloadURL(snapshot.ref);
                currentQuoteAttachmentUrls.push(downloadURL);
            }
        }

        let pdfDownloadUrl = '';
        let pdfStoragePath = '';

        // Success: Handle both URL (legacy) and storagePath (new)
        if (data.storagePath) {
            pdfStoragePath = data.storagePath;
            const fileRef = ref(storage, data.storagePath);
            pdfDownloadUrl = await getDownloadURL(fileRef);
            els.quotePdfLink.href = pdfDownloadUrl;
        } else if (data.url) {
            pdfDownloadUrl = data.url;
            // If only URL is returned, we don't have a storagePath to save.
        } else {
            throw new Error("No URL or storagePath returned from server");
        }

        els.quotePdfLink.href = pdfDownloadUrl;
        els.btnSendEmail.dataset.pdfUrl = pdfDownloadUrl;

        // Persist Quote Data
        const reqRef = doc(db, "requests", currentQuoteRequest.id);

        // Calculate Quote Total for Persistence
        const quoteTotalValue = totals.total;

        const updateData = {
            quote_total: quoteTotalValue,
            quote_generated_at: new Date()
        };
        if (pdfDownloadUrl) {
            updateData.quote_pdf_url = pdfDownloadUrl;
            // We historically saved storagePath, but it breaks links. 
            // Always prefer full download URL.
        }
        await updateDoc(reqRef, updateData);

        // Keep the order in step with the latest quote (Dec 2026): a re-quoted request that already has an
        // order gets the new total and balance, so the order never shows a stale total or a fake overpayment.
        const linkedOrderForQuote = orders.find(o => (o.request_id === currentQuoteRequest.id || o.id === currentQuoteRequest.id) && o.status !== 'VOIDED');
        if (linkedOrderForQuote && Math.abs((parseFloat(linkedOrderForQuote.total_price) || 0) - quoteTotalValue) > 0.005) {
            // Balance stays quote minus gross payments. A partial refund is not credited back onto the bill.
            const paidSoFar = orderGrossPaid(linkedOrderForQuote);
            await updateDoc(doc(db, "orders", linkedOrderForQuote.id), {
                total_price: quoteTotalValue,
                balance_due: orderBalanceDue({ total_price: quoteTotalValue, amount_paid: paidSoFar }),
                updated_at: new Date()
            });
        }

        // Update local object immediately for UI responsiveness
        currentQuoteRequest.quote_total = quoteTotalValue;
        currentQuoteRequest.quote_pdf_url = pdfDownloadUrl; // Update with what was saved

        els.quoteResult.classList.remove('hidden');
        els.btnSendEmail.disabled = false;
        els.btnSendEmail.style.opacity = '1';

    } catch (error) {
        console.error("PDF Error:", error);
        alert("Error: " + error.message);
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
}

async function sendEmail() {
    const btn = els.btnSendEmail;
    const originalText = btn.textContent;
    btn.textContent = 'Sending...';
    btn.disabled = true;

    try {
        const pdfUrl = btn.dataset.pdfUrl;
        const cust = customers[currentQuoteRequest.customer_id] || {};
        const customerEmail = cust.email || (String(currentQuoteRequest.customer_id || '').includes('@') ? currentQuoteRequest.customer_id : '');
        if (!customerEmail) throw new Error('This request has no customer email on file. Add one on the Customers tab, then send the quote.');
        const emailMessage = document.getElementById('quote-email-message').value;

        const projectId = firebaseConfig.authDomain ? firebaseConfig.authDomain.split('.')[0] : 'baked-by-bostik';
        const fnUrl = `https://us-central1-${projectId}.cloudfunctions.net/dispatchQuoteEmail`;

        if (!auth.currentUser) throw new Error('Not signed in');
        const idToken = await auth.currentUser.getIdToken();

        const res = await fetch(fnUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${idToken}`
            },
            body: JSON.stringify({
                customerEmail: customerEmail,
                customerName: cust.name || 'Valued Customer',
                pdfUrl: pdfUrl,
                emailMessage: emailMessage,
                imageUrls: currentQuoteAttachmentUrls // M18 Support Attachments
            })
        });

        if (!res.ok) throw new Error("Failed to send email");

        const data = await res.json();

        if (data.message && data.message.includes("Simulation")) {
            alert("⚠️ SIMULATION MODE\n\nEmail was NOT sent because SMTP credentials are missing in the server configuration.\n\nPlease add SMTP_EMAIL and SMTP_PASSWORD to your Firebase Functions environment variables.");
        } else {
            alert("Email sent successfully!");
            // Move to 'QUOTING' column if not already booked/completed
            // Move to 'QUOTING' column if not already booked/completed
            const updates = {
                quote_last_sent: new Date(),
                status: 'QUOTING'
            };
            // Only update status if meaningful
            if (currentQuoteRequest.status === 'BOOKED' || currentQuoteRequest.status === 'COMPLETED') {
                delete updates.status;
            }

            const reqRef = doc(db, "requests", currentQuoteRequest.id);
            await updateDoc(reqRef, updates);
        }

        els.quoteModal.classList.add('hidden');

    } catch (error) {
        console.error(error);
        alert("Error sending email: " + error.message);
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
}

// --- CUSTOMERS LOGIC ---

function initCustomersLogic() {
    if (els.customerSearch) {
        els.customerSearch.addEventListener('input', (e) => {
            renderCustomersTable(e.target.value);
        });
    }
    if (els.selectAllCheckbox) {
        els.selectAllCheckbox.addEventListener('change', toggleSelectAllCustomers);
    }
    if (els.btnDeleteSelected) {
        els.btnDeleteSelected.addEventListener('click', deleteSelectedCustomers);
    }
    if (els.btnSaveCustomer) {
        els.btnSaveCustomer.addEventListener('click', saveCustomer);
    }
    const onReviewToggle = (e) => {
        const btn = e.target.closest('[data-action="toggle-review-tag"]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        toggleReviewTag(btn.dataset.custId, btn);
    };
    document.getElementById('page-customers')?.addEventListener('click', onReviewToggle);
    els.customerModal?.addEventListener('click', onReviewToggle);
}

async function toggleReviewTag(custId, btn) {
    if (!custId) return;
    const cust = customers[custId] || {};
    const currently = hasReviewTag(cust);
    const tags = customerTags(cust).filter(t => t !== REVIEW_TAG);
    if (!currently) tags.push(REVIEW_TAG);
    const oldLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    try {
        await updateDoc(doc(db, "customers", custId), { tags, updated_at: new Date() });
        customers[custId] = { ...cust, tags };
        refreshReviewTagViews(custId);
    } catch (err) {
        console.error('Could not update the REVIEW tag', err);
        alert('Could not update the REVIEW tag. The customer record may be missing.');
        if (btn) btn.textContent = oldLabel;
    } finally {
        if (btn) btn.disabled = false;
    }
}

function refreshReviewTagViews(custId) {
    renderCustomersTable(els.customerSearch ? els.customerSearch.value : '');
    renderTable();
    renderBoard();
    if (els.customerModal && !els.customerModal.classList.contains('hidden') && els.editCustId && els.editCustId.value === custId) {
        syncCustomerModalReviewTag(custId);
    }
    if (currentModalRequestId && els.modal && !els.modal.classList.contains('hidden')) {
        const req = requests.find(r => r.id === currentModalRequestId);
        if (req && req.customer_id === custId) renderModal();
    }
}

function syncCustomerModalReviewTag(custId) {
    const wrap = document.getElementById('edit-cust-review-wrap');
    if (!wrap) return;
    wrap.innerHTML = customerReviewSectionHtml(custId);
}

async function fetchAllCustomers() {
    try {
        const q = query(collection(db, "customers"), orderBy("name")); // Order by name
        const snapshot = await getDocs(q);

        snapshot.forEach(doc => {
            const data = doc.data();
            customers[doc.id] = data; // Update cache
        });

        renderCustomersTable();
        renderTable();
        renderBoard();

    } catch (error) {
        console.error("Error fetching customers:", error);
    }
}

function updateBulkDeleteUI() {
    const count = selectedCustomerIds.size;
    els.selectedCountSpan.textContent = count;
    if (count > 0) {
        els.btnDeleteSelected.classList.remove('hidden');
    } else {
        els.btnDeleteSelected.classList.add('hidden');
    }

    // Update Select All Checkbox state
    const visibleRows = document.querySelectorAll('.customer-checkbox');
    if (visibleRows.length > 0 && visibleRows.length === count) {
        els.selectAllCheckbox.checked = true;
        els.selectAllCheckbox.indeterminate = false;
    } else if (count > 0) {
        els.selectAllCheckbox.checked = false;
        els.selectAllCheckbox.indeterminate = true;
    } else {
        els.selectAllCheckbox.checked = false;
        els.selectAllCheckbox.indeterminate = false;
    }
}

function toggleSelectAllCustomers(e) {
    const isChecked = e.target.checked;
    const inputs = document.querySelectorAll('.customer-checkbox');

    inputs.forEach(input => {
        input.checked = isChecked;
        if (isChecked) {
            selectedCustomerIds.add(input.dataset.id);
        } else {
            selectedCustomerIds.delete(input.dataset.id);
        }
    });
    updateBulkDeleteUI();
}

async function deleteSelectedCustomers() {
    const count = selectedCustomerIds.size;
    if (count === 0) return;

    if (confirm(`Are you sure you want to PERMANENTLY delete ${count} customers? This cannot be undone.`)) {
        const btn = els.btnDeleteSelected;
        btn.textContent = 'Deleting...';
        btn.disabled = true;

        try {
            const promises = [];
            selectedCustomerIds.forEach(id => {
                promises.push(deleteDoc(doc(db, "customers", id)).then(async () => {
                    // Cascade delete requests and their associated orders
                    const userRequests = requests.filter(r => r.customer_id === id);
                    for (const req of userRequests) {
                        try {
                            await deleteDoc(doc(db, "requests", req.id));
                            const relOrders = orders.filter(o => o.request_id === req.id || o.id === req.id);
                            for (const o of relOrders) {
                                await deleteOrderAndPayments(o.id);
                            }
                        } catch (e) {
                            console.warn("Cascade delete error for request", req.id, e);
                        }
                    }
                }));
                delete customers[id]; // Update local cache immediately
            });

            await Promise.all(promises);

            selectedCustomerIds.clear();
            renderCustomersTable(els.customerSearch.value);
            updateBulkDeleteUI();
            alert(`Successfully deleted ${count} customers.`);

        } catch (error) {
            console.error("Bulk delete error:", error);
            alert("Error deleting customers: " + error.message);
        } finally {
            btn.innerHTML = `Delete Selected (<span id="selected-count">0</span>)`;
            btn.disabled = false;
            els.selectedCountSpan = document.getElementById('selected-count'); // Re-bind if lost? No, innerHTML replaced it.
            // Better restore safely
            btn.innerHTML = `Delete Selected (<span id="selected-count">${selectedCustomerIds.size}</span>)`;
            // Re-bind specific element ref if needed, but els.selectedCountSpan holds the old node which is gone.
            els.selectedCountSpan = document.getElementById('selected-count');
            updateBulkDeleteUI();
        }
    }
}

function renderCustomersTable(searchTerm = '') {
    // Note: selectedCustomerIds is global, we keep selections even if filtered out, 
    // unless we want to clear them. For now, let's keep them.

    if (!els.customersTableBody) return;
    els.customersTableBody.innerHTML = '';


    // Convert cache to array
    const all = Object.entries(customers).map(([id, data]) => ({ id, ...data }));

    // Configure Search
    const lowerTerm = searchTerm.toLowerCase();
    const filtered = all.filter(c => {
        return (c.name || '').toLowerCase().includes(lowerTerm) ||
            (c.email || '').toLowerCase().includes(lowerTerm) ||
            (c.phone || '').includes(lowerTerm);
    });

    if (filtered.length === 0) {
        els.customersEmptyState.classList.remove('hidden');
        return;
    }
    els.customersEmptyState.classList.add('hidden');

    filtered.forEach(c => {
        const tr = document.createElement('tr');
        // Handle timestamp or missing date
        let lastOrder = '-';
        if (c.last_updated && c.last_updated.seconds) {
            lastOrder = new Date(c.last_updated.seconds * 1000).toLocaleDateString();
        }

        tr.innerHTML = `
            <td><input type="checkbox" class="customer-checkbox" data-id="${esc(c.id)}" ${selectedCustomerIds.has(c.id) ? 'checked' : ''}></td>
            <td><strong>${esc(c.name || 'Unknown')}</strong> ${reviewToggleHtml(c.id, hasReviewTag(c))}</td>

            <td><a href="mailto:${esc(c.email || '')}">${esc(c.email || '-')}</a></td>
            <td>${esc(c.phone || '-')}</td>
            <td>${esc(lastOrder)}</td>
            <td>
                <div class="action-buttons">
                    <button class="btn-icon btn-edit-customer" data-id="${esc(c.id)}" title="Edit">
                        <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"></path></svg>
                    </button>
                    <button class="btn-icon btn-view-history" data-id="${esc(c.id)}" title="History">
                        <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
                    </button>
                    <button class="btn-icon btn-delete-customer delete" data-id="${esc(c.id)}" title="Delete">
                        <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
                    </button>
                </div>
            </td>
        `;

        // Checkbox listener
        tr.querySelector('.customer-checkbox').addEventListener('change', (e) => {
            if (e.target.checked) {
                selectedCustomerIds.add(c.id);
            } else {
                selectedCustomerIds.delete(c.id);
            }
            updateBulkDeleteUI();
        });

        // Edit Button
        tr.querySelector('.btn-edit-customer').addEventListener('click', () => {
            openCustomerModal(c.id);
        });

        // History: the customer record shows past requests at the bottom
        tr.querySelector('.btn-view-history').addEventListener('click', () => {
            openCustomerModal(c.id);
            setTimeout(() => { els.custHistoryList?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, 150);
        });

        // Delete Customer Logic
        tr.querySelector('.btn-delete-customer').addEventListener('click', async () => {
            if (confirm(`Are you sure you want to delete customer "${c.name}" (${c.email})?\n\nThis cannot be undone.`)) {
                try {
                    await deleteDoc(doc(db, "customers", c.id));
                    // Cascade delete requests and their associated orders
                    const userRequests = requests.filter(r => r.customer_id === c.id);
                    for (const req of userRequests) {
                        try {
                            await deleteDoc(doc(db, "requests", req.id));
                            const relOrders = orders.filter(o => o.request_id === req.id || o.id === req.id);
                            for (const o of relOrders) {
                                await deleteOrderAndPayments(o.id);
                            }
                        } catch (e) {
                            console.warn("Cascade delete error for request", req.id, e);
                        }
                    }
                    // Also remove from local cache for instant feedback
                    delete customers[c.id];
                    renderCustomersTable(els.customerSearch ? els.customerSearch.value : '');
                } catch (err) {
                    console.error("Error deleting customer:", err);
                    alert("Failed to delete customer: " + err.message);
                }
            }
        });

        els.customersTableBody.appendChild(tr);
    });
}

function openCustomerModal(id) {
    els.editCustId.value = id || '';

    if (id) {
        // Edit Mode
        const cust = customers[id];
        if (!cust) return;
        els.editCustName.value = cust.name || '';
        els.editCustEmail.value = cust.email || '';
        els.editCustPhone.value = cust.phone || '';
        els.editCustAddress.value = cust.address || '';
        if (els.editCustNotes) els.editCustNotes.value = cust.customer_notes || '';
        els.customerModal.querySelector('h2').textContent = 'Edit Customer';
        syncCustomerModalReviewTag(id);
    } else {
        // Create Mode
        els.editCustName.value = '';
        els.editCustEmail.value = '';
        els.editCustPhone.value = '';
        els.editCustAddress.value = '';
        if (els.editCustNotes) els.editCustNotes.value = '';
        els.customerModal.querySelector('h2').textContent = 'New Customer';
        if (els.custHistoryList) els.custHistoryList.innerHTML = '<p class="text-muted">New customer (no history).</p>';
        const wrap = document.getElementById('edit-cust-review-wrap');
        if (wrap) wrap.innerHTML = '<p class="text-muted" style="font-size:0.85rem;">Save the customer first, then you can add the REVIEW tag.</p>';
    }

    // Populate History
    if (id && els.custHistoryList) {
        els.custHistoryList.innerHTML = '';
        const customerRequests = requests.filter(r => r.customer_id === id).sort((a, b) => (b.created_at?.seconds || 0) - (a.created_at?.seconds || 0));

        if (customerRequests.length === 0) {
            els.custHistoryList.innerHTML = '<p class="text-muted">No past orders found.</p>';
        } else {
            customerRequests.forEach(req => {
                const date = req.created_at ? new Date(req.created_at.seconds * 1000).toLocaleDateString() : 'N/A';
                const status = req.status || 'NEW';
                const item = document.createElement('div');
                item.className = 'history-item';
                item.style.padding = '0.5rem';
                item.style.borderBottom = '1px solid #eee';
                item.innerHTML = `
                    <div style="display:flex; justify-content:space-between;">
                        <span><strong>#${esc(String(req.id).slice(0, 6))}</strong> - ${esc(date)}</span>
                        <span class="status-badge status-${esc(status)}" style="font-size:0.75rem; padding:2px 6px;">${esc(status)}</span>
                    </div>
                    <div style="font-size:0.85rem; color:#666;">
                        ${esc(req.step1_data?.category || 'Order')} · ${esc(req.step1_data?.event_date || 'No Date')}
                    </div>
                 `;
                els.custHistoryList.appendChild(item);
            });
        }
    }

    els.customerModal.classList.remove('hidden');
}

async function saveCustomer(e) {
    if (e) e.preventDefault(); // In case it's a form submit

    const id = els.editCustId.value;
    const name = els.editCustName.value.trim();
    const email = els.editCustEmail.value.trim();
    const phone = els.editCustPhone.value.trim();
    const address = els.editCustAddress.value.trim();
    const customerNotes = els.editCustNotes ? els.editCustNotes.value.trim() : undefined;

    if (!name || !email) {
        alert("Name and Email are required.");
        return;
    }

    const btn = els.btnSaveCustomer;
    const originalText = btn.textContent;
    btn.textContent = 'Saving...';
    btn.disabled = true;

    try {
        let finalId = id;
        if (id) {
            // Update
            const custRef = doc(db, "customers", id);
            const updates = {
                name: name,
                email: email,
                phone: phone,
                address: address,
                updated_at: new Date()
            };
            if (customerNotes !== undefined) updates.customer_notes = customerNotes;
            await updateDoc(custRef, updates);

            // Local Cache
            if (customers[id]) customers[id] = { ...customers[id], ...updates };
            alert("Customer updated successfully!");
        } else {
            // Create
            const newCust = {
                name: name,
                email: email,
                phone: phone,
                address: address,
                created_at: new Date(),
                updated_at: new Date()
            };
            if (customerNotes) newCust.customer_notes = customerNotes;
            const docRef = await addDoc(collection(db, "customers"), newCust);
            finalId = docRef.id;

            // Local Cache
            customers[docRef.id] = newCust;
            alert("Customer created successfully!");
        }

        renderCustomersTable(els.customerSearch ? els.customerSearch.value : '');
        els.customerModal.classList.add('hidden');

        // If invoked from Request Modal (inline creation)
        if (els.newReqModal && !els.newReqModal.classList.contains('hidden')) {
            populateCustomerDropdown();
            els.newReqCustomer.value = finalId;
        }

    } catch (error) {
        console.error("Error saving customer:", error);
        alert("Failed to save customer.");
    } finally {
        btn.textContent = originalText;
        btn.disabled = false;
    }
}

// --- MANUAL ENTRY LOGIC ---

function initNewRequestLogic() {
    // New Request Button
    if (els.btnNewRequest) {
        els.btnNewRequest.addEventListener('click', () => {
            // Populate customer dropdown
            populateCustomerDropdown();
            // Reset form
            if (els.newReqForm) els.newReqForm.reset();
            // Set default date to today or tomorrow
            const tomorrow = new Date();
            tomorrow.setDate(tomorrow.getDate() + 1);
            document.getElementById('new-req-date').valueAsDate = tomorrow;

            els.newReqModal.classList.remove('hidden');
        });
    }

    // New Customer Button (Customers Page)
    if (els.btnAddCustomer) {
        els.btnAddCustomer.addEventListener('click', () => {
            openCustomerModal(null); // null means create mode
        });
    }

    // Inline Create Customer (New Request Modal)
    if (els.linkCreateCustInline) {
        els.linkCreateCustInline.addEventListener('click', (e) => {
            e.preventDefault();
            els.newReqModal.classList.add('hidden');
            openCustomerModal(null);
            // We could add logic to reopen request modal after save, 
            // but for now, let's keep it simple. User can re-open.
        });
    }

    // New Request Form Submit
    if (els.newReqForm) {
        els.newReqForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = els.newReqForm.querySelector('button[type="submit"]');
            const originalText = btn.textContent;
            btn.textContent = 'Creating...';
            btn.disabled = true;

            try {
                const custId = els.newReqCustomer.value;
                const date = document.getElementById('new-req-date').value;
                const cat = document.getElementById('new-req-cat').value;
                const notes = document.getElementById('new-req-notes').value;

                if (!custId) throw new Error("Please select a customer.");

                // Create Request Doc
                const reqData = {
                    customer_id: custId,
                    created_at: new Date(),
                    updated_at: new Date(),
                    status: 'NEW',
                    step1_data: {
                        category: cat,
                        event_date: date, // Format YYYY-MM-DD
                        fulfillment: 'Pickup', // Default to Pickup for manual
                        quantity_value: '1', // Default
                        rush_flag: false
                    },
                    step2_data: {
                        notes: notes,
                        budget_range: 'TBD',
                        theme_keywords: 'Manual Entry'
                    }
                };

                const docRef = await addDoc(collection(db, "requests"), reqData);
                console.log("Created request:", docRef.id);

                els.newReqModal.classList.add('hidden');

                // Open the detail modal for further editing/viewing
                // Need to wait for snapshot to update requests array?
                // Snapshot listener is fast, but we can verify.
                // Or just open it directly if we fetch it?
                // Let's wait a small delay or rely on snapshot.
                // Ideally, we just push to local requests array temporarily or wait.
                // Let's just alert for now or try to open.

                setTimeout(() => {
                    openModal(docRef.id);
                }, 500);

            } catch (error) {
                console.error("Error creating request:", error);
                alert("Error: " + error.message);
            } finally {
                btn.textContent = originalText;
                btn.disabled = false;
            }
        });
    }
}

function populateCustomerDropdown() {
    if (!els.newReqCustomer) return;

    els.newReqCustomer.innerHTML = '<option value="">Select a Customer...</option>';

    // Sort customers by name
    const sorted = Object.entries(customers)
        .map(([id, data]) => ({ id, ...data }))
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    sorted.forEach(c => {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = `${c.name} (${c.email})`;
        els.newReqCustomer.appendChild(opt);
    });
}

// --- MILESTONE 4: DEPOSIT & ORDERS ---

function openDepositModal(req) {
    if (!els.depositModal) return;

    // Prefill
    els.depositReqId.value = req.id;
    els.depositCustId.value = req.customer_id;

    // Attempt to guess total from Quote items if available
    // (This works if we stored quote items in local state when generating PDF, 
    // but we didn't explicitly persist them in 'req' yet. 
    // We can leave it 0 or try to use currentQuoteItems if the user just viewed the quote modal)
    els.depositTotal.value = '';
    els.depositAmount.value = '';
    if (els.depositDate) { els.depositDate.value = chicagoTodayYmd(); els.depositDate.max = chicagoTodayYmd(); }

    els.depositModal.classList.remove('hidden');

    // Auto-fill Total from Quote if available (User Feedback)
    if (req.quote_total) {
        els.depositTotal.value = req.quote_total;
        // Optional: Set deposit to 50%?
        // els.depositAmount.value = (req.quote_total * 0.5).toFixed(2);
    }
}

function initRecordDepositLogic() {
    if (!els.depositForm) return;

    els.depositForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const btn = els.depositForm.querySelector('button[type="submit"]');
        const originalText = btn.textContent;
        btn.textContent = 'Processing...';
        btn.disabled = true;

        try {
            const reqId = els.depositReqId.value;
            const custId = els.depositCustId.value;
            const total = parseFloat(els.depositTotal.value);
            const amount = parseFloat(els.depositAmount.value);
            const note = els.depositNote.value;
            const receivedYmd = els.depositDate ? els.depositDate.value : '';

            if (!reqId || !custId) throw new Error("Missing request context.");
            if (amount > 0 && !receivedYmd) throw new Error("Please enter the date the deposit was received.");

            // A request should have one order. If one exists, record this as a payment on it instead (audit M11).
            const existing = orders.find(o => o.request_id === reqId);
            if (existing) {
                els.depositModal.classList.add('hidden');
                if (confirm(`This request already has an order (${String(existing.id).slice(-8)}). Record this amount as a payment on that order instead?`)) {
                    openPaymentModal(existing.id);
                    if (els.paymentAmount) els.paymentAmount.value = isNaN(amount) ? '' : amount;
                }
                return;
            }

            // 1. Create Order
            const orderData = {
                customer_id: custId,
                request_id: reqId,
                total_price: total,
                amount_paid: amount, // Gross cash received. Partial refunds later live in amount_refunded.
                balance_due: orderBalanceDue({ total_price: total, amount_paid: amount }),
                status: 'OPEN',
                created_at: new Date(),
                updated_at: new Date()
            };

            // 2. Order and its first payment are written together, so the order never exists without its payment
            const orderRef = doc(collection(db, "orders"));
            const batch = writeBatch(db);
            batch.set(orderRef, orderData);
            if (amount > 0) {
                const paymentData = {
                    amount: amount,
                    date: chicagoNoon(receivedYmd), // the day it was received (noon Chicago time)
                    entered_at: new Date(),
                    note: note || 'Initial Deposit',
                    method: 'Manual'
                };
                batch.set(doc(collection(db, "orders", orderRef.id, "payments")), paymentData);
            }
            await batch.commit();
            console.log("Order created:", orderRef.id);

            // 3. Update Request Status
            const reqRef = doc(db, "requests", reqId);
            await updateDoc(reqRef, {
                status: 'BOOKED',
                updated_at: new Date()
            });

            // UI Cleanup
            alert("Deposit recorded! Request marked as BOOKED.");
            els.depositModal.classList.add('hidden');
            els.modal.classList.add('hidden'); // Close detail modal too

            // Render will update automatically via listeners

        } catch (error) {
            console.error("Error recording deposit:", error);
            alert("Error: " + error.message);
        } finally {
            btn.textContent = originalText;
            btn.disabled = false;
        }
    });
}

function openPaymentModal(orderId) {
    if (!els.paymentModal) return;
    els.paymentOrderId.value = orderId;
    els.paymentAmount.value = '';
    els.paymentNote.value = 'Subsequent Payment';
    if (els.paymentDate) { els.paymentDate.value = chicagoTodayYmd(); els.paymentDate.max = chicagoTodayYmd(); }
    els.paymentModal.classList.remove('hidden');
}

function initRecordPaymentLogic() {
    if (!els.paymentForm) return;

    els.paymentForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const btn = els.paymentForm.querySelector('button[type="submit"]');
        const originalText = btn.textContent;
        btn.textContent = 'Processing...';
        btn.disabled = true;

        try {
            const orderId = els.paymentOrderId.value;
            const amount = parseFloat(els.paymentAmount.value);
            const note = els.paymentNote.value;
            const method = els.paymentMethod.value;
            const receivedYmd = els.paymentDate ? els.paymentDate.value : chicagoTodayYmd();

            if (!orderId || isNaN(amount) || amount <= 0) {
                throw new Error("Invalid payment details.");
            }
            if (!receivedYmd) throw new Error("Please enter the date the payment was received.");

            // Get current order
            const orderRef = doc(db, "orders", orderId);
            const orderSnap = await getDoc(orderRef);
            if (!orderSnap.exists()) throw new Error("Order not found.");
            const orderData = orderSnap.data();

            // Create Payment Sub-Document
            const paymentData = {
                amount: amount,
                kind: 'payment',
                date: chicagoNoon(receivedYmd), // the day it was received (noon Chicago time)
                entered_at: new Date(),
                note: note || 'Payment',
                method: method
            };
            await addDoc(collection(db, "orders", orderId, "payments"), paymentData);

            // Update parent order. amount_paid stays gross; a later refund does not reduce it.
            const currentPaid = orderGrossPaid(orderData);
            const newPaid = round2(currentPaid + amount);
            const total = parseFloat(orderData.total_price) || 0;

            await updateDoc(orderRef, {
                amount_paid: newPaid,
                balance_due: orderBalanceDue({ total_price: total, amount_paid: newPaid }),
                updated_at: new Date()
            });

            alert("Payment recorded successfully!");
            els.paymentModal.classList.add('hidden');
            // Ledger will auto-update via onSnapshot

        } catch (error) {
            console.error("Error recording payment:", error);
            alert("Error: " + error.message);
        } finally {
            btn.textContent = originalText;
            btn.disabled = false;
        }
    });
}

function openRefundModal(orderId) {
    if (!els.refundModal) return;
    const order = orders.find(o => o.id === orderId);
    if (!order || order.status === 'VOIDED') return;
    els.refundOrderId.value = orderId;
    els.refundAmount.value = '';
    els.refundNote.value = '';
    if (els.refundMethod) els.refundMethod.value = 'Venmo';
    if (els.refundDate) { els.refundDate.value = chicagoTodayYmd(); els.refundDate.max = chicagoTodayYmd(); }
    const available = refundAvailable(order);
    if (els.refundAmount) els.refundAmount.max = available > 0 ? available.toFixed(2) : '0.00';
    const summary = document.getElementById('refund-summary');
    if (summary) {
        const owed = orderBalanceDue(order);
        const owedText = owed < -0.004
            ? `Overpaid by ${fmtMoney(Math.abs(owed))}.`
            : `Balance due stays ${fmtMoney(Math.max(0, owed))}.`;
        const already = orderAmountRefunded(order);
        summary.textContent = `Collected ${fmtMoney(orderGrossPaid(order))}`
            + (already > 0.004 ? ` · already refunded ${fmtMoney(already)}` : '')
            + ` · available to refund ${fmtMoney(available)}. ${owedText} A refund does not add that money back onto what the customer owes.`;
    }
    els.refundModal.classList.remove('hidden');
}

function initRecordRefundLogic() {
    if (!els.refundForm) return;

    els.refundForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const btn = els.refundForm.querySelector('button[type="submit"]');
        const originalText = btn.textContent;
        btn.textContent = 'Processing...';
        btn.disabled = true;

        try {
            const orderId = els.refundOrderId.value;
            const amount = round2(parseFloat(els.refundAmount.value));
            const note = els.refundNote.value.trim();
            const method = els.refundMethod.value;
            const issuedYmd = els.refundDate ? els.refundDate.value : chicagoTodayYmd();

            if (!orderId) throw new Error('Missing order.');
            if (!issuedYmd) throw new Error('Please enter the date the refund was issued.');
            if (!note) throw new Error('Enter a reason for the refund.');
            if (!REFUND_METHODS.includes(method)) throw new Error('Choose how the refund was sent.');

            const orderRef = doc(db, 'orders', orderId);
            const orderSnap = await getDoc(orderRef);
            if (!orderSnap.exists()) throw new Error('Order not found.');
            const orderData = orderSnap.data();
            if (orderData.status === 'VOIDED') {
                throw new Error('This order is voided. Voiding already removes it from revenue. Record a refund only on an order that is still open.');
            }
            const rejection = refundRejection(orderData, amount);
            if (rejection) throw new Error(rejection);

            const after = orderAfterRefund(orderData, amount);
            // The payment row and the order totals commit together, so revenue never counts a refund the order does not know about.
            const batch = writeBatch(db);
            batch.set(doc(collection(db, 'orders', orderId, 'payments')), {
                amount: -amount,
                kind: 'refund',
                date: chicagoNoon(issuedYmd),
                entered_at: new Date(),
                note,
                method
            });
            batch.update(orderRef, {
                amount_refunded: after.amount_refunded,
                balance_due: after.balance_due,
                updated_at: new Date()
            });
            await batch.commit();

            const owed = after.balance_due;
            const owedText = owed < -0.004
                ? `The customer is overpaid by ${fmtMoney(Math.abs(owed))}.`
                : `The customer still owes ${fmtMoney(Math.max(0, owed))}.`;
            alert(`Refund of ${fmtMoney(amount)} recorded. Net collected is now ${fmtMoney(after.net_collected)}. ${owedText}`);
            els.refundModal.classList.add('hidden');
            refreshModalPayments();
        } catch (error) {
            console.error('Error recording refund:', error);
            alert('Error: ' + error.message);
        } finally {
            btn.textContent = originalText;
            btn.disabled = false;
        }
    });
}


// --- ANALYTICS LOGIC (Milestone 5) ---

let revenueChartInstance = null;
let selectedRevenueYear = null; // "YYYY", chosen in the year picker on the Analytics page
let productMixChartInstance = null;
let leadsSourceChartInstance = null;

function initAnalyticsLogic() {
    const btnExport = document.getElementById('btn-export-csv');
    if (btnExport) {
        btnExport.addEventListener('click', exportCSV);
    }

    // Year picker for the monthly chart (filled in by updateCharts)
    const yearSelect = document.getElementById('revenue-year-select');
    if (yearSelect) {
        yearSelect.addEventListener('change', () => {
            selectedRevenueYear = yearSelect.value;
            updateCharts();
        });
    }
}

/**
 * Normalize order category strings to canonical title-case values.
 * Handles legacy lowercase values and old "Custom Cake" label.
 */
function normalizeCategory(cat) {
    if (!cat) return 'Other';
    const lower = cat.toLowerCase().trim();
    if (lower === 'cakes' || lower === 'custom cake') return 'Cakes';
    if (lower === 'cookies') return 'Cookies';
    if (lower === 'cupcakes') return 'Cupcakes';
    return cat; // Return original if no match
}

function updateCharts() {
    const ctxRevenue = document.getElementById('revenueChart');
    if (ctxRevenue) {
        const monthLabels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

        // For Table
        const revenueItems = [];
        // Every dollar of net cash, dated: each payment's own date, with refunds as negative amounts
        // on the day they were issued. If the payment rows are missing or don't add up to net collected,
        // the net total is placed on the order date. Either way the amounts add up to the same net the
        // Revenue total uses. Balance due stays quote minus gross payments, so a refund is not "still owed".
        const entries = [];

        orders.forEach(order => {
            // Milestone 23: Ignore VOIDED or dead/missing requests
            if (order.status === 'VOIDED') return;
            const linkedReq = requests.find(r => r.id === order.request_id || r.id === order.id);
            if (!linkedReq || linkedReq.status === 'DEAD') return;

            const date = toDate(order.created_at) || toDate(order.date);

            const collected = orderNetCollected(order);
            const refunded = orderAmountRefunded(order);
            const outstanding = orderBalanceDue(order);

            const cached = orderPayments[order.id];
            revenueCashEntries(order, cached ? cached.list : null, date).forEach(entry => entries.push(entry));

            // Lookup Linked Request for details
            const itemsStr = linkedReq ? (linkedReq.step1_data?.category || "Custom Order") : "Unknown Request";

            // Collect for table
            revenueItems.push({
                dateObj: date || new Date(0), // for sort
                dateStr: date ? fmtChicagoDate(date) : 'N/A',
                custName: order.customer_name || (customers[order.customer_id]?.name) || "Unknown",
                items: itemsStr,
                collected: collected,
                refunded: refunded,
                outstanding: outstanding,
                reqId: order.request_id // Store for click handler
            });
        });

        if (typeof seasonalOrders !== 'undefined') {
            seasonalOrders.forEach(order => {
                if (order.status !== 'CONFIRMED' && order.status !== 'COMPLETED') return;

                const date = toDate(order.created_at) || toDate(order.date);
                const collected = parseFloat(order.total_price) || 0;
                entries.push({ date, amount: collected });

                revenueItems.push({
                    dateObj: date || new Date(0),
                    dateStr: date ? fmtChicagoDate(date) : 'N/A',
                    custName: order.parent_name || "Unknown",
                    items: `Seasonal: ${order.num_sets} Sets`,
                    collected: collected,
                    outstanding: 0,
                    reqId: null,
                    seasonalId: order.id
                });
            });
        }

        // Year picker (Dec 2026): every year that has revenue, plus this year. Defaults to this year, or to
        // the latest year with revenue when this year has none yet (so it isn't blank on Jan 1).
        const byYear = {};
        entries.forEach(en => {
            if (!en.date || !en.amount) return;
            const ymd = chicagoYmd(en.date);
            const y = ymd.slice(0, 4), m = Number(ymd.slice(5, 7)) - 1;
            byYear[y] = byYear[y] || new Array(12).fill(0);
            byYear[y][m] += en.amount;
        });
        const thisYear = chicagoTodayYmd().slice(0, 4);
        const years = Array.from(new Set([...Object.keys(byYear), thisYear])).sort().reverse();
        if (!selectedRevenueYear || !years.includes(selectedRevenueYear)) {
            const withData = Object.keys(byYear).sort().reverse();
            selectedRevenueYear = byYear[thisYear] ? thisYear : (withData[0] || thisYear);
        }
        const yearSelect = document.getElementById('revenue-year-select');
        if (yearSelect) {
            const want = years.join(',');
            if (yearSelect.dataset.years !== want) {
                yearSelect.innerHTML = years.map(y => `<option value="${esc(y)}">${esc(y)}</option>`).join('');
                yearSelect.dataset.years = want;
            }
            yearSelect.value = selectedRevenueYear;
        }
        const yearValues = byYear[selectedRevenueYear] || new Array(12).fill(0);
        const yearTotal = yearValues.reduce((a, v) => a + v, 0);
        const titleEl = document.getElementById('revenue-chart-title');
        if (titleEl) titleEl.textContent = `Monthly Revenue (${selectedRevenueYear}) · ${fmtMoney(yearTotal)}`;
        const revenueByMonth = {};
        monthLabels.forEach((m, i) => revenueByMonth[m] = Math.round(yearValues[i] * 100) / 100);
        const dataValues = monthLabels.map(m => revenueByMonth[m]);

        if (revenueChartInstance) {
            revenueChartInstance.data.datasets[0].data = dataValues;
            revenueChartInstance.update();
        } else {
            revenueChartInstance = new Chart(ctxRevenue, {
                type: 'bar',
                data: {
                    labels: monthLabels,
                    datasets: [{
                        label: 'Net collected ($)',
                        data: dataValues,
                        backgroundColor: '#10b981',
                        borderRadius: 4
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { display: false } },
                    scales: {
                        y: {
                            beginAtZero: true,
                            ticks: { callback: function (value) { return '$' + value; } }
                        }
                    }
                }
            });
        }

        // Render Revenue Table
        const tableBody = document.getElementById('revenue-table-body');
        if (tableBody) {
            tableBody.innerHTML = '';

            // Hack: Update header if it exists to match new columns
            const tableHeader = document.querySelector('#page-analytics .data-table thead tr');
            if (tableHeader) {
                tableHeader.innerHTML = `
                    <th>Date</th>
                    <th>Customer</th>
                    <th>Items</th>
                    <th>Collected</th>
                    <th>Outstanding</th>
                `;
            }

            // Sort by Date Descending
            revenueItems.sort((a, b) => b.dateObj - a.dateObj);

            if (revenueItems.length === 0) {
                tableBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:1rem;">No revenue recorded yet.</td></tr>';
            } else {
                revenueItems.forEach(item => {
                    const tr = document.createElement('tr');
                    tr.style.cursor = 'pointer';
                    // Inline hover effect for simplicity
                    tr.onmouseover = function () { this.style.backgroundColor = '#f3f4f6'; };
                    tr.onmouseout = function () { this.style.backgroundColor = ''; };

                    // Add Click Handler
                    tr.onclick = function () {
                        if (item.reqId) {
                            openModal(item.reqId);
                        } else if (item.seasonalId && typeof openSeasonalModal === 'function') {
                            openSeasonalModal(item.seasonalId);
                        } else {
                            alert("No linked request details found (ID missing on order).");
                        }
                    };

                    const outstandingClass = item.outstanding > 0.004 ? 'color: #ef4444; font-weight:bold;' : 'color: #d1d5db;';
                    const refundNote = item.refunded > 0.004
                        ? `<div style="color:#b91c1c; font-size:0.75rem; font-weight:600;">Refunded ${esc(fmtMoney(item.refunded))}</div>`
                        : '';

                    tr.innerHTML = `
                        <td>${esc(item.dateStr)}</td>
                        <td><strong>${esc(item.custName)}</strong></td>
                        <td>${esc(item.items)}</td>
                        <td style="color: #10b981; font-weight:bold;">${esc(fmtMoney(item.collected))}${refundNote}</td>
                        <td style="${outstandingClass}">${esc(fmtMoney(item.outstanding))}</td>
                    `;
                    tableBody.appendChild(tr);
                });
            }
        }
    }

    // Check Product Mix Chart as well to ensure it updates if on same page
    const ctxMix = document.getElementById('productMixChart');
    if (ctxMix) {
        const counts = {};

        requests.forEach(req => {
            const cat = normalizeCategory(req.step1_data?.category || 'Other');
            counts[cat] = (counts[cat] || 0) + 1;
        });

        const labels = Object.keys(counts);
        const data = Object.values(counts);

        const backgroundColors = [
            '#F472B6', '#60A5FA', '#FBBF24', '#A78BFA', '#34D399', '#9CA3AF'
        ];

        if (productMixChartInstance) {
            productMixChartInstance.data.labels = labels;
            productMixChartInstance.data.datasets[0].data = data;
            productMixChartInstance.update();
        } else {
            productMixChartInstance = new Chart(ctxMix, {
                type: 'doughnut',
                data: {
                    labels: labels,
                    datasets: [{
                        data: data,
                        backgroundColor: backgroundColors,
                        borderWidth: 0
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { position: 'bottom' } }
                }
            });
        }
    }

    // --- Leads by Source Chart ---
    const ctxLeads = document.getElementById('leadsSourceChart');
    if (ctxLeads) {
        const sourceCounts = {};

        requests.forEach(req => {
            let source = req.step2_data?.hear_about_us;
            if (!source) return;
            // Normalize: strip referral name suffix (e.g. "Friend/Family Referral: Jane" -> "Friend/Family Referral")
            source = source.replace(/:\s*.+$/, '').trim();
            sourceCounts[source] = (sourceCounts[source] || 0) + 1;
        });

        const sourceLabels = Object.keys(sourceCounts).sort((a, b) => sourceCounts[b] - sourceCounts[a]);
        const sourceData = sourceLabels.map(l => sourceCounts[l]);
        const totalLeads = sourceData.reduce((sum, v) => sum + v, 0);

        // --- Per-bar color mapping ---
        function getSourceColor(label) {
            const l = label.toLowerCase();
            if (l.includes('google'))          return '#4285F4'; // Google blue
            if (l.includes('social') || l.includes('instagram') || l.includes('facebook') || l.includes('tiktok')) return '#E1306C'; // Social pink
            if (l.includes('friend') || l.includes('family') || l.includes('referral')) return '#10B981'; // Emerald green
            if (l.includes('returning') || l.includes('repeat') || l.includes('customer')) return '#F59E0B'; // Amber
            if (l.includes('not specified') || l.includes('unknown') || l === '') return '#D1D5DB'; // Light gray
            return '#6B7280'; // Default gray for "Other" / unrecognized
        }
        const barColors = sourceLabels.map(l => getSourceColor(l));

        // --- Populate KPI Cards ---
        const kpiTotal = document.getElementById('leads-kpi-total');
        const kpiTop   = document.getElementById('leads-kpi-top');
        const kpiRef   = document.getElementById('leads-kpi-referral');

        if (kpiTotal) kpiTotal.textContent = totalLeads || '0';

        if (kpiTop) {
            kpiTop.textContent = sourceLabels.length > 0 ? sourceLabels[0] : '—';
        }

        if (kpiRef) {
            const referralCount = sourceLabels.reduce((sum, l) => {
                if (l.toLowerCase().includes('friend') || l.toLowerCase().includes('family') || l.toLowerCase().includes('referral')) {
                    return sum + sourceCounts[l];
                }
                return sum;
            }, 0);
            const referralPct = totalLeads > 0 ? Math.round((referralCount / totalLeads) * 100) : 0;
            kpiRef.textContent = referralPct + '%';
        }

        if (leadsSourceChartInstance) {
            leadsSourceChartInstance.data.labels = sourceLabels;
            leadsSourceChartInstance.data.datasets[0].data = sourceData;
            leadsSourceChartInstance.data.datasets[0].backgroundColor = barColors;
            leadsSourceChartInstance.update();
        } else {
            leadsSourceChartInstance = new Chart(ctxLeads, {
                type: 'bar',
                data: {
                    labels: sourceLabels,
                    datasets: [{
                        label: 'Leads',
                        data: sourceData,
                        backgroundColor: barColors,
                        borderRadius: 6,
                        barThickness: 22
                    }]
                },
                options: {
                    indexAxis: 'y',
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: function(context) {
                                    const count = context.parsed.x;
                                    const pct = totalLeads > 0 ? Math.round((count / totalLeads) * 100) : 0;
                                    return `  ${count} lead${count !== 1 ? 's' : ''} (${pct}%)`;
                                }
                            },
                            backgroundColor: 'rgba(26, 42, 58, 0.92)',
                            titleColor: '#E8B4B8',
                            bodyColor: '#ffffff',
                            borderColor: 'rgba(255,255,255,0.15)',
                            borderWidth: 1,
                            padding: 10,
                            cornerRadius: 8
                        }
                    },
                    scales: {
                        x: {
                            beginAtZero: true,
                            ticks: { stepSize: 1, color: '#94A3B8', font: { size: 11 } },
                            grid: { color: 'rgba(0,0,0,0.04)' }
                        },
                        y: {
                            ticks: { color: '#64748B', font: { size: 12, weight: '500' } },
                            grid: { display: false }
                        }
                    }
                }
            });
        }
    }

}

// One CSV cell: always quoted, quotes doubled, and a leading = + - @ (or tab/CR) neutralised so a
// spreadsheet never treats a customer's text as a formula (audit M17)
function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
}

function exportCSV() {
    if (!orders || orders.length === 0) {
        alert("No orders available to export.");
        return;
    }

    let csvContent = "data:text/csv;charset=utf-8,";
    // Amount Paid stays gross cash received. Net Collected is what to sum for revenue (paid minus partial refunds).
    // Orders with no refund have the same number in both columns.
    csvContent += "Date,Order ID,Customer Name,Customer Email,Items Summary,Amount Paid ($),Amount Refunded ($),Net Collected ($)\n";

    orders.forEach(order => {
        if (order.status === 'VOIDED') return; // cancelled orders are not revenue
        let dateStr = "N/A";
        if (order.created_at && order.created_at.seconds) {
            dateStr = new Date(order.created_at.seconds * 1000).toLocaleDateString();
        }

        const id = order.id || "";

        let custName = order.customer_name || "Unknown";
        let custEmail = order.customer_email || "";

        if (custName === "Unknown" && order.customer_id && customers[order.customer_id]) {
            custName = customers[order.customer_id].name;
            custEmail = customers[order.customer_id].email;
        }

        let itemsStr = "";
        if (order.items && Array.isArray(order.items)) {
            itemsStr = order.items.map(i => `${i.qty}x ${i.name}`).join("; ");
        } else if (order.step1_data) {
            itemsStr = `${order.step1_data.category}`;
        }
        const amountPaid = orderGrossPaid(order);
        const amountRefunded = orderAmountRefunded(order);
        const netCollected = orderNetCollected(order);

        const row = [dateStr, id, custName, custEmail, itemsStr, amountPaid.toFixed(2), amountRefunded.toFixed(2), netCollected.toFixed(2)].map(csvCell).join(",");

        csvContent += row + "\n";
    });

    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    const filename = `orders_export_${new Date().toISOString().slice(0, 10)}.csv`;
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();

    document.body.removeChild(link);
}

// =============================================================================
// GALLERY MANAGEMENT (Milestone 11)
// =============================================================================

let galleryItems = []; // All items
let galleryCategories = []; // All categories
let currentGalleryFilter = 'all';
let currentVisibilityFilter = 'all'; // 'all' | 'visible' | 'hidden', set by the Total / Visible / Hidden boxes
let selectedFiles = [];
// Drag-and-Drop State
let isReordering = false;
let sortableInstance = null;

async function initGallery() {
    // Fetch categories
    const categoriesSnap = await getDocs(query(collection(db, 'gallery_categories'), orderBy('sort_order')));
    galleryCategories = withBuiltinGalleryCategories(categoriesSnap.docs.map(doc => ({ id: doc.id, ...doc.data() })));

    // Fetch items
    const itemsSnap = await getDocs(query(collection(db, 'gallery_items'), orderBy('sort_order')));
    galleryItems = itemsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    renderGalleryFilters();
    renderGalleryGrid();
    updateGalleryStats();
    initSortable(); // Initialize drag-and-drop
    initVisibilityFilter();
    refreshIphonePhotoButton();

    // Event listeners
    document.getElementById('btn-upload-images').addEventListener('click', openUploadModal);
    document.getElementById('btn-manage-categories').addEventListener('click', openCategoryManagerModal);
    document.getElementById('btn-fix-iphone-photos').onclick = fixOldIphonePhotos;
}

// Old iPhone (HEIC) photos uploaded before photo-convert.js existed: convert them to JPEG in place.
// Each converted gallery entry keeps original_image_url / original_storage_path (homepage entries keep
// original_url), and the HEIC files themselves stay in Storage, so nothing is lost.
// deep: also read the first bytes of every other photo, to catch iPhone photos saved under a .jpg name.
async function findOldIphonePhotos(deep = false) {
    const snap = await getDoc(doc(db, 'site_content', 'homepage'));
    const homepage = snap.exists() ? snap.data() : {};
    const candidates = [
        ...galleryItems.map(item => ({ item, url: item.image_url })),
        { kind: 'hero_single', entry: homepage.hero_single, url: homepage.hero_single?.url },
        ...(homepage.featured || []).map(entry => ({ kind: 'featured', entry, url: entry?.url })),
        ...(homepage.themes || []).map(entry => ({ kind: 'theme', entry, url: entry?.url }))
    ].filter(c => c.url);

    const found = [];
    const unsure = [];
    for (const c of candidates) {
        (isHeicUrl(c.url) || isHeicUrl(c.item?.thumb_url) ? found : unsure).push(c);
    }
    if (deep) {
        for (let i = 0; i < unsure.length; i += 8) {
            const batch = unsure.slice(i, i + 8);
            const flags = await Promise.all(batch.map(c => urlHoldsHeic(c.url).catch(() => false)));
            batch.forEach((c, n) => { if (flags[n]) found.push(c); });
        }
    }
    return {
        homepage,
        items: found.filter(c => c.item).map(c => c.item),
        spots: found.filter(c => !c.item)
    };
}

async function refreshIphonePhotoButton() {
    const btn = document.getElementById('btn-fix-iphone-photos');
    if (!btn) return;
    const { items, spots } = await findOldIphonePhotos();
    const total = items.length + spots.length;
    btn.style.display = total ? '' : 'none';
    btn.textContent = `Fix ${total} old iPhone photo${total === 1 ? '' : 's'}`;
}

async function convertStoredPhoto(url, storagePath) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const blob = await res.blob();
    const original = new File([blob], 'photo.heic', { type: 'image/heic' });
    const jpeg = await toUploadablePhoto(original);
    if (jpeg === original) throw new Error('Conversion failed'); // toUploadablePhoto hands back the original on failure
    const fileRef = ref(storage, storagePath);
    await uploadBytes(fileRef, jpeg);
    return await getDownloadURL(fileRef);
}

async function fixOldIphonePhotos() {
    const btn = document.getElementById('btn-fix-iphone-photos');
    btn.disabled = true;
    btn.textContent = 'Checking all photos...';
    const { items, homepage, spots } = await findOldIphonePhotos(true);
    const total = items.length + spots.length;
    const minutes = Math.max(1, Math.ceil(total * 2 / 60));
    if (!total || !confirm(`Convert ${total} old iPhone photo${total === 1 ? '' : 's'} to JPEG so every browser can show them?\n\nThe original files are kept. This takes about ${minutes} minute${minutes === 1 ? '' : 's'}; keep this page open until it finishes.`)) {
        btn.disabled = false;
        await refreshIphonePhotoButton();
        if (!total) alert('No iPhone photos left to convert.');
        return;
    }

    let converted = 0;
    let homepageChanged = false;
    const failed = [];

    for (const item of items) {
        btn.textContent = `Converting ${converted + failed.length + 1} of ${total}...`;
        try {
            const storagePath = `gallery/converted/${item.id}.jpg`;
            const url = await convertStoredPhoto(item.image_url, storagePath);
            const changes = {
                image_url: url,
                thumb_url: url,
                storage_path: storagePath,
                original_image_url: item.image_url,
                original_storage_path: item.storage_path || null,
                converted_at: serverTimestamp()
            };
            await updateDoc(doc(db, 'gallery_items', item.id), changes);
            Object.assign(item, changes);
            converted++;
        } catch (err) {
            console.error('Could not convert gallery photo', item.id, err);
            failed.push(item.display_name || item.id);
        }
    }

    for (const spot of spots) {
        btn.textContent = `Converting ${converted + failed.length + 1} of ${total}...`;
        try {
            const url = await convertStoredPhoto(spot.entry.url, `site_content/homepage/${spot.kind}_${Date.now()}_converted.jpg`);
            spot.entry.original_url = spot.entry.url;
            spot.entry.url = url;
            homepageChanged = true;
            converted++;
        } catch (err) {
            console.error('Could not convert homepage photo', spot.kind, err);
            failed.push(`homepage ${spot.kind}`);
        }
    }
    if (homepageChanged) {
        await updateDoc(doc(db, 'site_content', 'homepage'), {
            hero_single: homepage.hero_single || null,
            featured: homepage.featured || [],
            themes: homepage.themes || [],
            updated_at: serverTimestamp()
        });
    }

    btn.disabled = false;
    renderGalleryGrid();
    await refreshIphonePhotoButton();
    alert(`Converted ${converted} of ${total} photos.` + (failed.length ? `\n\nCould not convert: ${failed.join(', ')}` : ''));
}

// Initialize SortableJS
function initSortable() {
    const grid = document.getElementById('admin-gallery-grid');
    sortableInstance = new Sortable(grid, {
        animation: 150,
        disabled: true, // Disabled by default until "Reorder" is clicked
        ghostClass: 'sortable-ghost',
        dragClass: 'sortable-drag',
        onEnd: handleReorder
    });
}

// Toggle Reorder Mode
window.toggleReorderMode = function () {
    isReordering = !isReordering;
    const btn = document.getElementById('btn-reorder-mode');
    const grid = document.getElementById('admin-gallery-grid');

    if (isReordering) {
        // Enable Sorting
        sortableInstance.option("disabled", false);
        grid.classList.add('reorder-mode');
        btn.classList.add('active');
        btn.innerHTML = `
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M5 13l4 4L19 7" />
            </svg>
            Done Reordering
        `;
        // Disable other controls
        document.getElementById('btn-upload-images').disabled = true;
        document.getElementById('btn-manage-categories').disabled = true;
        // Reordering needs every photo on screen (handleReorder maps grid positions onto galleryItems)
        if (currentGalleryFilter !== 'all' || currentVisibilityFilter !== 'all') {
            alert("Note: You can only reorder when viewing all images. Switching to All now.");
            currentGalleryFilter = 'all';
            currentVisibilityFilter = 'all';
            renderGalleryFilters();
            highlightVisibilityFilter();
            renderGalleryGrid();
        }
    } else {
        // Disable Sorting
        sortableInstance.option("disabled", true);
        grid.classList.remove('reorder-mode');
        btn.classList.remove('active');
        btn.innerHTML = `
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
            </svg>
            Reorder Items
        `;
        // Enable other controls
        document.getElementById('btn-upload-images').disabled = false;
        document.getElementById('btn-manage-categories').disabled = false;

        // Refresh grid to ensure sort order conformity (optional but safe)
        renderGalleryGrid();
    }
};

// Handle Drop Event
async function handleReorder(evt) {
    if (evt.oldIndex === evt.newIndex) return;

    const itemEl = evt.item;
    const movedItemId = itemEl.dataset.id;

    // Get current visible items (should be ALL if enforced)
    // We reuse galleryItems because we force 'all' filter
    // But wait, renderGalleryGrid() might filter items visually. 
    // Sortable works on DOM elements.
    // If filter is active, indices won't match global galleryItems indices.
    // We forced 'all' filter in toggleReorderMode, so grid matches galleryItems (mostly).
    // EXCEPT hidden items? No, admins see hidden items.
    // So grid should match galleryItems exactly if filtered by 'all'.

    // 1. Update local array
    const movedItem = galleryItems[evt.oldIndex];
    galleryItems.splice(evt.oldIndex, 1);
    galleryItems.splice(evt.newIndex, 0, movedItem);

    // 2. Prepare Batch Update
    const batch = writeBatch(db);
    let updateCount = 0;

    // Optimally, only update items strictly between min(old, new) and max(old, new)
    // But updating all is safer for consistency if array is small < 500
    // Let's update all for simplicity and robustness

    galleryItems.forEach((item, index) => {
        if (item.sort_order !== index) {
            item.sort_order = index; // Update local
            const ref = doc(db, 'gallery_items', item.id);
            batch.update(ref, { sort_order: index });
            updateCount++;
        }
    });


    try {
        await batch.commit();
        showNotification('✓ New order saved!', 'success');
    } catch (err) {
        console.error("Error reordering:", err);
        showNotification('Error saving order: ' + err.message, 'error');
        // Revert UI if needed? For now, just alert.
    }
}

function renderGalleryFilters() {
    const container = document.getElementById('admin-gallery-filters');
    container.innerHTML = '';

    withBuiltinGalleryCategories(galleryCategories).forEach(cat => {
        const btn = document.createElement('button');
        btn.className = 'filter-btn' + (cat.slug === currentGalleryFilter ? ' active' : '');
        btn.textContent = cat.label;
        btn.dataset.slug = cat.slug;
        btn.addEventListener('click', () => {
            currentGalleryFilter = cat.slug;
            renderGalleryFilters();
            renderGalleryGrid();
        });
        container.appendChild(btn);
    });
}

function renderGalleryGrid() {
    const grid = document.getElementById('admin-gallery-grid');
    const emptyState = document.getElementById('gallery-empty-state');

    let filteredItems = galleryItems;
    if (currentGalleryFilter !== 'all') {
        filteredItems = galleryItems.filter(item => item.categories && item.categories.includes(currentGalleryFilter));
    }
    if (currentVisibilityFilter === 'visible') filteredItems = filteredItems.filter(item => item.visible);
    if (currentVisibilityFilter === 'hidden') filteredItems = filteredItems.filter(item => !item.visible);

    if (filteredItems.length === 0) {
        grid.innerHTML = '';
        emptyState.querySelector('p').textContent = galleryItems.length
            ? 'No images match this view.'
            : 'No images found. Click "Upload Images" to get started.';
        emptyState.classList.remove('hidden');
        return;
    }

    emptyState.classList.add('hidden');
    grid.innerHTML = '';

    filteredItems.forEach(item => {
        const card = document.createElement('div');
        card.className = 'gallery-card';
        card.style.cssText = 'position:relative; border-radius:8px; overflow:hidden; cursor:pointer; box-shadow:0 1px 3px rgba(0,0,0,0.1);' + (item.visible ? '' : 'opacity:0.5;');

        const img = document.createElement('img');
        img.src = item.thumb_url || item.image_url;
        img.alt = item.display_name;
        img.style.cssText = 'width:100%; height:200px; object-fit:cover;';
        card.appendChild(img);

        const overlay = document.createElement('div');
        overlay.className = 'gallery-card-overlay';
        overlay.style.cssText = 'position:absolute; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.6); display:flex; align-items:center; justify-content:center; gap:0.5rem; opacity:0; transition:opacity 0.2s;';
        card.addEventListener('mouseenter', () => overlay.style.opacity = '1');
        card.addEventListener('mouseleave', () => overlay.style.opacity = '0');

        // Edit button
        const editBtn = document.createElement('button');
        editBtn.innerHTML = '✏️';
        editBtn.style.cssText = 'background:white; border:none; border-radius:50%; width:36px; height:36px; cursor:pointer; font-size:16px;';
        editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openEditImageModal(item.id);
        });
        overlay.appendChild(editBtn);

        // Visibility toggle
        const visBtn = document.createElement('button');
        visBtn.innerHTML = item.visible ? '👁️' : '🙈';
        visBtn.style.cssText = 'background:white; border:none; border-radius:50%; width:36px; height:36px; cursor:pointer; font-size:16px;';
        visBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            await updateDoc(doc(db, 'gallery_items', item.id), { visible: !item.visible });
            item.visible = !item.visible;
            renderGalleryGrid();
            updateGalleryStats();
        });
        overlay.appendChild(visBtn);

        // Delete button
        const delBtn = document.createElement('button');
        delBtn.innerHTML = '🗑️';
        delBtn.style.cssText = 'background:white; border:none; border-radius:50%; width:36px; height:36px; cursor:pointer; font-size:16px;';
        delBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!confirm(`Delete "${item.display_name}"?`)) return;

            try {
                // Delete from Firestore
                await deleteDoc(doc(db, 'gallery_items', item.id));

                // Delete from Storage, unless another entry still uses the file (older uploads were
                // stored under their plain file name, so duplicates can share one file)
                const path = item.storage_path;
                const shared = galleryItems.some(i => i.id !== item.id && (i.storage_path === path || i.original_storage_path === path));
                if (path && !shared) {
                    try {
                        await deleteObject(ref(storage, path));
                    } catch (err) {
                        if (err.code !== 'storage/object-not-found') throw err; // already gone
                    }
                }

                // Remove from memory
                galleryItems = galleryItems.filter(i => i.id !== item.id);
                renderGalleryGrid();
                updateGalleryStats();
                alert('Image deleted successfully');
            } catch (err) {
                console.error('Delete error:', err);
                alert('Error deleting image: ' + err.message);
            }
        });
        overlay.appendChild(delBtn);

        card.appendChild(overlay);
        grid.appendChild(card);
    });
}

// The Total / Visible / Hidden boxes above the gallery double as a filter (combined with the category tabs).
function initVisibilityFilter() {
    document.querySelectorAll('.stat-card[data-visibility]').forEach(card => {
        card.onclick = () => setVisibilityFilter(card.dataset.visibility);
        card.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setVisibilityFilter(card.dataset.visibility);
            }
        };
    });
    highlightVisibilityFilter();
}

function setVisibilityFilter(value) {
    if (isReordering) return; // reordering needs every photo on screen
    currentVisibilityFilter = value;
    highlightVisibilityFilter();
    renderGalleryGrid();
}

function highlightVisibilityFilter() {
    document.querySelectorAll('.stat-card[data-visibility]').forEach(card => {
        const on = card.dataset.visibility === currentVisibilityFilter;
        card.classList.toggle('active', on);
        card.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
}

function updateGalleryStats() {
    document.getElementById('gallery-count-total').textContent = galleryItems.length;
    document.getElementById('gallery-count-visible').textContent = galleryItems.filter(i => i.visible).length;
    document.getElementById('gallery-count-hidden').textContent = galleryItems.filter(i => !i.visible).length;
    document.getElementById('gallery-count-categories').textContent = galleryCategories.length;
}

// Upload Modal
function openUploadModal() {
    const modal = document.getElementById('upload-images-modal');
    modal.classList.remove('hidden');

    // Populate category checkboxes
    const container = document.getElementById('upload-category-checkboxes');
    container.innerHTML = '';
    galleryCategories = withBuiltinGalleryCategories(galleryCategories);
    selectableGalleryCategories(galleryCategories).forEach(cat => {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex; align-items:center; gap:0.5rem; padding:0.5rem; border:1px solid #e5e7eb; border-radius:4px; cursor:pointer; height:100%; box-sizing:border-box; word-break:break-word;';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = cat.slug;
        label.appendChild(checkbox);
        label.appendChild(document.createTextNode(cat.label));
        container.appendChild(label);
    });

    // Drag & drop
    const dropzone = document.getElementById('upload-dropzone');
    const fileInput = document.getElementById('upload-file-input');

    dropzone.onclick = () => fileInput.click();

    dropzone.ondragover = (e) => {
        e.preventDefault();
        dropzone.style.borderColor = '#10b981';
    };

    dropzone.ondragleave = () => {
        dropzone.style.borderColor = '#e5e7eb';
    };

    dropzone.ondrop = (e) => {
        e.preventDefault();
        dropzone.style.borderColor = '#e5e7eb';
        handleFileSelect(e.dataTransfer.files);
    };

    fileInput.onchange = () => handleFileSelect(fileInput.files);

    // Upload button
    document.getElementById('btn-start-upload').onclick = handleImageUpload;

    // Close modal
    modal.querySelector('.close-modal').onclick = () => {
        modal.classList.add('hidden');
        selectedFiles = [];
        document.getElementById('upload-file-list').innerHTML = '';
        document.getElementById('btn-start-upload').disabled = true;
    };
}

function handleFileSelect(files) {
    selectedFiles = Array.from(files);
    const list = document.getElementById('upload-file-list');
    list.innerHTML = '';

    selectedFiles.forEach(file => {
        const item = document.createElement('div');
        item.textContent = file.name;
        item.style.cssText = 'padding:0.25rem 0; color:#374151;';
        list.appendChild(item);
    });

    document.getElementById('btn-start-upload').disabled = selectedFiles.length === 0;
}

async function handleImageUpload() {
    const checkboxes = document.querySelectorAll('#upload-category-checkboxes input[type="checkbox"]:checked');
    const selectedCategories = Array.from(checkboxes).map(cb => cb.value);

    if (selectedCategories.length === 0) {
        alert('Please select at least one category');
        return;
    }

    if (selectedFiles.length === 0) {
        alert('Please select images to upload');
        return;
    }

    const progressContainer = document.getElementById('upload-progress-container');
    const progressBar = document.getElementById('upload-progress');
    const progressText = document.getElementById('upload-progress-text');
    progressContainer.classList.remove('hidden');

    let completed = 0;
    const total = selectedFiles.length;

    for (const file of selectedFiles) {
        try {
            // iPhone photos become JPEG first so every browser can show them
            const photo = await toUploadablePhoto(file);

            // Upload to Storage (unique name, so two uploads of the same photo never share one file)
            const storagePath = `gallery/${Date.now()}_${photo.name}`;
            const storageRef = ref(storage, storagePath);
            await uploadBytes(storageRef, photo);
            const downloadURL = await getDownloadURL(storageRef);

            // Extract metadata
            const nameWithoutExt = photo.name.replace(/\.(jpg|jpeg|png)$/i, '');
            const displayName = nameWithoutExt.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            const tags = nameWithoutExt.split('-').map(t => t.charAt(0).toUpperCase() + t.slice(1)).join(', ');

            // Create Firestore doc
            const newDoc = await addDoc(collection(db, 'gallery_items'), {
                image_url: downloadURL,
                thumb_url: downloadURL,
                storage_path: storagePath,
                categories: selectedCategories,
                display_name: displayName,
                tags: tags,
                sort_order: galleryItems.length + completed + 1,
                visible: true,
                uploaded_at: serverTimestamp(),
                uploaded_by: currentUser.email
            });

            galleryItems.push({
                id: newDoc.id,
                image_url: downloadURL,
                thumb_url: downloadURL,
                storage_path: storagePath,
                categories: selectedCategories,
                display_name: displayName,
                tags: tags,
                sort_order: galleryItems.length + completed,
                visible: true,
                uploaded_by: currentUser.email
            });

            completed++;
            progressBar.value = (completed / total) * 100;
            progressText.textContent = `Uploaded ${completed}/${total}`;

        } catch (err) {
            console.error('Upload error:', err);
            alert(`Error uploading ${file.name}: ${err.message}`);
        }
    }

    // Close modal and refresh
    document.getElementById('upload-images-modal').classList.add('hidden');
    progressContainer.classList.add('hidden');
    selectedFiles = [];
    renderGalleryGrid();
    updateGalleryStats();
    alert(`Successfully uploaded ${completed}/${total} images`);
}

// Edit Image Modal
function openEditImageModal(imageId) {
    const item = galleryItems.find(i => i.id === imageId);
    if (!item) return;

    const modal = document.getElementById('edit-image-modal');
    modal.classList.remove('hidden');

    document.getElementById('edit-image-id').value = item.id;
    document.getElementById('edit-image-name').value = item.display_name;
    document.getElementById('edit-image-tags').value = item.tags;
    document.getElementById('edit-image-visible').checked = item.visible;

    // Populate category checkboxes
    const container = document.getElementById('edit-image-category-checkboxes');
    container.innerHTML = '';
    galleryCategories = withBuiltinGalleryCategories(galleryCategories);
    selectableGalleryCategories(galleryCategories).forEach(cat => {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex; align-items:center; gap:0.5rem; padding:0.5rem; border:1px solid #e5e7eb; border-radius:4px; cursor:pointer; height:100%; box-sizing:border-box; word-break:break-word;';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = cat.slug;
        checkbox.checked = item.categories && item.categories.includes(cat.slug);
        label.appendChild(checkbox);
        label.appendChild(document.createTextNode(cat.label));
        container.appendChild(label);
    });

    // Save button
    document.getElementById('btn-save-image').onclick = async () => {
        const newName = document.getElementById('edit-image-name').value;
        const newTags = document.getElementById('edit-image-tags').value;
        const newVisible = document.getElementById('edit-image-visible').checked;
        const checkboxes = document.querySelectorAll('#edit-image-category-checkboxes input[type="checkbox"]:checked');
        const newCategories = Array.from(checkboxes).map(cb => cb.value);

        try {
            await updateDoc(doc(db, 'gallery_items', item.id), {
                display_name: newName,
                tags: newTags,
                visible: newVisible,
                categories: newCategories
            });

            // Update in memory
            item.display_name = newName;
            item.tags = newTags;
            item.visible = newVisible;
            item.categories = newCategories;

            modal.classList.add('hidden');
            renderGalleryGrid();
            updateGalleryStats();
            alert('Image updated successfully');
        } catch (err) {
            console.error('Update error:', err);
            alert('Error updating image: ' + err.message);
        }
    };

    // Close modal
    modal.querySelector('.close-modal').onclick = () => modal.classList.add('hidden');
}

// Category Manager Modal
function openCategoryManagerModal() {
    const modal = document.getElementById('manage-categories-modal');
    modal.classList.remove('hidden');

    renderCategoriesTable();

    // Add category button
    document.getElementById('btn-add-category').onclick = async () => {
        // Single prompt for Category Name (acts as label)
        const label = prompt('Enter new Category Name:\nExample: Custom Treats');

        if (!label || label.trim() === '') {
            return; // User cancelled or entered empty string
        }

        // Auto-generate slug from label
        // 1. Lowercase
        // 2. Replace spaces with hyphens
        // 3. Remove non-alphanumeric chars (except hyphens)
        const slug = label.trim().toLowerCase()
            .replace(/\s+/g, '-')
            .replace(/[^a-z0-9-]/g, '');

        // Final validation
        if (slug.length < 2) {
            alert('Could not generate a valid slug from that name. Please try a name with letters/numbers.');
            return;
        }

        try {
            const docRef = await addDoc(collection(db, 'gallery_categories'), {
                slug: slug,
                label: label.trim(),
                sort_order: galleryCategories.length,
                created_at: serverTimestamp()
            });

            galleryCategories.push({
                id: docRef.id,
                slug: slug,
                label: label.trim(),
                sort_order: galleryCategories.length
            });

            renderCategoriesTable();
            renderGalleryFilters();
            updateGalleryStats();

            alert(`✓ Category "${label}" added successfully!`);
        } catch (err) {
            console.error('Error adding category:', err);
            alert('Error adding category: ' + err.message);
        }
    };


    // Close modal
    modal.querySelector('.close-modal').onclick = () => modal.classList.add('hidden');
}

function renderCategoriesTable() {
    const tbody = document.getElementById('categories-table-body');
    tbody.innerHTML = '';

    galleryCategories.forEach(cat => {
        const imageCount = galleryItems.filter(item => item.categories && item.categories.includes(cat.slug)).length;

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${esc(cat.label)}</td>
            <td>${esc(cat.slug)}</td>
            <td>${esc(cat.sort_order)}</td>
            <td>${imageCount}</td>
            <td>
                <button type="button" class="btn-text" style="color:#ef4444;" data-action="delete-category">Delete</button>
            </td>
        `;
        tr.querySelector('[data-action="delete-category"]').addEventListener('click', () => window.deleteCategory(cat.id, cat.slug));
        tbody.appendChild(tr);
    });
}

window.deleteCategory = async function (catId, slug) {
    if (slug === 'all') {
        alert('Cannot delete the "All" category');
        return;
    }

    // Count images in this category
    const imageCount = galleryItems.filter(item => item.categories && item.categories.includes(slug)).length;

    // Strong confirmation - must type category name
    const confirmText = prompt(
        `⚠️ WARNING: Delete category "${slug}"?\n\n` +
        `This category has ${imageCount} image(s).\n` +
        `Images will NOT be deleted, but will lose this category tag.\n\n` +
        `To confirm deletion, type the category name exactly: ${slug}`
    );

    if (confirmText !== slug) {
        if (confirmText !== null) {
            alert('Category deletion cancelled. Name did not match.');
        }
        return;
    }

    try {
        await deleteDoc(doc(db, 'gallery_categories', catId));
        galleryCategories = galleryCategories.filter(c => c.id !== catId);
        renderCategoriesTable();
        renderGalleryFilters();
        updateGalleryStats();
        alert(`✓ Category "${slug}" deleted successfully.\n\n${imageCount} image(s) still exist but are no longer tagged with this category.`);
    } catch (err) {
        console.error('Error deleting category:', err);
        alert('Error deleting category: ' + err.message);
    }
};

// --- SITE CONTENT LOGIC (MILESTONE 20) ---
let siteContentFetched = false;
let currentSiteContent = {};

const THEME_CARD_COUNT = 8;
const FEATURED_COUNT = 4;

const THEME_CARD_DEFAULTS = [
    "Unicorns & Rainbows",
    "Baby Shower",
    "Seasonal",
    "Princess & Fairytale",
    "Sports & Teams",
    "Teachers & School",
    "Graduation",
    "Corporate & Events"
];

const THEME_CARD_LINK_DEFAULTS = [
    "unicorn",
    "baby",
    "seasonal",
    "princess",
    "sports",
    "teacher",
    "graduation",
    "corporate"
];

async function initSiteContent() {
    if (siteContentFetched) return;
    
    try {
        const docRef = doc(db, 'site_content', 'homepage');
        const docSnap = await getDoc(docRef);
        
        if (docSnap.exists()) {
            currentSiteContent = docSnap.data();
        } else {
            currentSiteContent = { hero: [], themes: [] };
        }
        
        renderSiteContentForm();
        siteContentFetched = true;
        
        // Bind save button
        document.getElementById('btn-save-sitecontent').onclick = saveSiteContent;
        
    } catch (err) {
        console.error("Error fetching site content:", err);
        alert("Could not load site content.");
    }
}

function renderSiteContentForm() {
    // 0. Hero Single Preview
    const heroSinglePreview = document.getElementById('hero-single-preview');
    const heroSingleInput = document.getElementById('hero-single-file');
    if (heroSinglePreview && currentSiteContent.hero_single && currentSiteContent.hero_single.url) {
        heroSinglePreview.src = currentSiteContent.hero_single.url;
    }
    if (heroSingleInput && heroSinglePreview) {
        heroSingleInput.onchange = (e) => {
            if (e.target.files && e.target.files[0]) {
                const reader = new FileReader();
                reader.onload = (ev) => { heroSinglePreview.src = ev.target.result; };
                reader.readAsDataURL(e.target.files[0]);
            }
        };
    }

    // 1. Featured Strip Previews
    const featuredData = currentSiteContent.featured || [];
    for (let i = 0; i < FEATURED_COUNT; i++) {
        const preview = document.getElementById(`featured-preview-${i}`);
        const input = document.getElementById(`featured-file-${i}`);
        
        if (featuredData[i] && featuredData[i].url) {
            preview.src = featuredData[i].url;
        }
        
        // Preview local file on select
        if (input) {
            input.onchange = (e) => {
                if (e.target.files && e.target.files[0]) {
                    const reader = new FileReader();
                    reader.onload = (ev) => { preview.src = ev.target.result; };
                    reader.readAsDataURL(e.target.files[0]);
                }
            };
        }
    }
    
    // 2. Generate 8 Theme Cards
    const themesData = currentSiteContent.themes || [];
    const themesContainer = document.getElementById('theme-cards-container');
    if (themesContainer) {
        themesContainer.innerHTML = '';
        
        for (let i = 0; i < THEME_CARD_COUNT; i++) {
            const tData = themesData[i] || { title: THEME_CARD_DEFAULTS[i], link: THEME_CARD_LINK_DEFAULTS[i], url: '' };
            const cardHtml = `
                <div class="content-item-card" style="border: 1px solid #e5e7eb; padding: 1rem; border-radius: 6px; text-align: center;">
                    <input type="text" id="theme-title-${i}" value="${esc(tData.title || '')}" placeholder="Theme Title" style="width: 100%; border:1px solid #ccc; border-radius:4px; padding:0.4rem; margin-bottom:0.5rem; font-weight:bold; text-align:center;">
                    <input type="text" id="theme-link-${i}" value="${esc(tData.link || THEME_CARD_LINK_DEFAULTS[i] || '')}" placeholder="Gallery Tags (e.g. princess, fairy)" title="The tag(s) used to filter images in the gallery when this theme is clicked. Separate multiple tags with commas." style="width: 100%; border:1px solid #ccc; border-radius:4px; padding:0.4rem; margin-bottom:0.5rem; font-size:0.85rem; text-align:center; color:#4b5563;">
                    <img id="theme-preview-${i}" src="${safeUrl(tData.url) || IMG_PLACEHOLDER}" style="width: 100%; height: 180px; object-fit: cover; border-radius: 4px; margin-bottom: 0.5rem;" />
                    <input type="file" id="theme-file-${i}" accept="image/*" style="width: 100%; font-size: 0.8rem;">
                </div>
            `;
            themesContainer.insertAdjacentHTML('beforeend', cardHtml);
        }
        
        // Bind change events for theme inputs
        for (let i = 0; i < THEME_CARD_COUNT; i++) {
            const input = document.getElementById(`theme-file-${i}`);
            const preview = document.getElementById(`theme-preview-${i}`);
            if (input) {
                input.onchange = (e) => {
                    if (e.target.files && e.target.files[0]) {
                        const reader = new FileReader();
                        reader.onload = (ev) => { preview.src = ev.target.result; };
                        reader.readAsDataURL(e.target.files[0]);
                    }
                };
            }
        }
    }
}

async function saveSiteContent() {
    const btn = document.getElementById('btn-save-sitecontent');
    const ogText = btn.textContent;
    btn.textContent = 'Saving...';
    btn.disabled = true;
    
    try {
        const updateData = {
            hero_single: currentSiteContent.hero_single || null,
            featured: currentSiteContent.featured || [],
            themes: currentSiteContent.themes || [],
            updated_at: serverTimestamp()
        };
        
        // 0. Process Hero Single Image
        const heroSingleInput = document.getElementById('hero-single-file');
        if (heroSingleInput && heroSingleInput.files && heroSingleInput.files.length > 0) {
            btn.textContent = `Uploading Hero Image...`;
            const file = await toUploadablePhoto(heroSingleInput.files[0]);
            const storagePath = `site_content/homepage/hero_single_${Date.now()}_${file.name}`;
            const storageRef = ref(storage, storagePath);
            await uploadBytes(storageRef, file);
            const url = await getDownloadURL(storageRef);
            
            updateData.hero_single = { url: url };
        }
        
        // 1. Process Featured Images
        for (let i = 0; i < FEATURED_COUNT; i++) {
            const input = document.getElementById(`featured-file-${i}`);
            if (input && input.files && input.files.length > 0) {
                btn.textContent = `Uploading Featured ${i+1}...`;
                const file = await toUploadablePhoto(input.files[0]);
                const storagePath = `site_content/homepage/featured_${Date.now()}_${file.name}`;
                const storageRef = ref(storage, storagePath);
                await uploadBytes(storageRef, file);
                const url = await getDownloadURL(storageRef);
                
                updateData.featured[i] = { url: url };
            }
            // Retain existing if no new file is selected.
        }
        
        // 2. Process Theme Cards
        for (let i = 0; i < THEME_CARD_COUNT; i++) {
            const input = document.getElementById(`theme-file-${i}`);
            const titleInput = document.getElementById(`theme-title-${i}`);
            const linkInput = document.getElementById(`theme-link-${i}`);
            
            if (!updateData.themes[i]) updateData.themes[i] = {};
            if (titleInput) updateData.themes[i].title = titleInput.value;
            if (linkInput) updateData.themes[i].link = linkInput.value.toLowerCase().trim();
            
            if (input && input.files && input.files.length > 0) {
                btn.textContent = `Uploading Theme ${i+1}...`;
                const file = await toUploadablePhoto(input.files[0]);
                const storagePath = `site_content/homepage/theme_${Date.now()}_${file.name}`;
                const storageRef = ref(storage, storagePath);
                await uploadBytes(storageRef, file);
                const url = await getDownloadURL(storageRef);
                
                updateData.themes[i].url = url;
            }
        }
        
        btn.textContent = 'Saving Document...';
        const docRef = doc(db, 'site_content', 'homepage');
        await setDoc(docRef, updateData, { merge: true });
        
        currentSiteContent = updateData;
        alert('Site Content updated successfully! Changes will appear on the homepage.');
        
    } catch (err) {
        console.error("Save site content error:", err);
        alert('Error saving site content: ' + err.message);
    } finally {
        btn.textContent = ogText;
        btn.disabled = false;
    }
}

// --- REVIEWS MODERATION ---
let unsubscribePendingReviews = null;
let unsubscribeApprovedReviews = null;

async function initReviews() {
    if (unsubscribePendingReviews) unsubscribePendingReviews();
    if (unsubscribeApprovedReviews) unsubscribeApprovedReviews();

    const pendingList = document.getElementById('pending-reviews-list');
    const pendingEmpty = document.getElementById('pending-reviews-empty');
    if (pendingList && pendingEmpty) {
        const qPending = query(collection(db, "pending_reviews"), orderBy("created_at", "asc"));
        unsubscribePendingReviews = onSnapshot(qPending, (snapshot) => {
            pendingList.innerHTML = '';
            pendingList.appendChild(pendingEmpty);
            
            if (snapshot.empty) {
                pendingEmpty.classList.remove('hidden');
            } else {
                pendingEmpty.classList.add('hidden');
                snapshot.forEach(docSnap => {
                    const data = docSnap.data();
                    data.id = docSnap.id;
                    const el = createReviewCard(data, true);
                    pendingList.appendChild(el);
                });
            }
        });
    }

    const approvedList = document.getElementById('approved-reviews-list');
    const approvedEmpty = document.getElementById('approved-reviews-empty');
    if (approvedList && approvedEmpty) {
        const qApproved = query(collection(db, "reviews"), orderBy("created_at", "desc"));
        unsubscribeApprovedReviews = onSnapshot(qApproved, async (snapshot) => {
            approvedList.innerHTML = '';
            approvedList.appendChild(approvedEmpty);
            
            if (snapshot.empty) {
                // an empty list stays empty: placeholder reviews are never written to the live site (audit N12)
                approvedEmpty.classList.remove('hidden');
            } else {
                approvedEmpty.classList.add('hidden');
                snapshot.forEach(docSnap => {
                    const data = docSnap.data();
                    data.id = docSnap.id;
                    const el = createReviewCard(data, false);
                    approvedList.appendChild(el);
                });
            }
        });
    }
}

function createReviewCard(review, isPending) {
    const card = document.createElement('div');
    card.style.border = '1px solid #e5e7eb';
    card.style.borderRadius = '6px';
    card.style.padding = '1rem';
    card.style.background = '#f9fafb';
    card.style.display = 'flex';
    card.style.justifyContent = 'space-between';
    card.style.alignItems = 'flex-start';
    
    let dateStr = 'Unknown Date';
    if (review.created_at) {
        const seconds = review.created_at.seconds || (new Date(review.created_at).getTime() / 1000);
        if (seconds) dateStr = new Date(seconds * 1000).toLocaleDateString();
    }
    
    let stars = '';
    const rating = Math.max(0, Math.min(5, Number(review.rating) || 5));
    for(let i=0; i<5; i++) {
        stars += (i < rating) ? '★' : '☆';
    }

    const contentDiv = document.createElement('div');
    contentDiv.innerHTML = `
        <div style="font-weight: 600; margin-bottom: 0.25rem;">${esc(review.name || 'Anonymous')} <span style="color: #fbbf24; margin-left: 0.5rem;">${stars}</span></div>
        <div style="font-size: 0.85rem; color: #6b7280; margin-bottom: 0.5rem;">Event: ${esc(review.event_date || 'N/A')} | Submitted: ${esc(dateStr)}</div>
        <div style="color: #374151; font-style: italic; white-space: pre-wrap;">"${esc(review.text || '')}"</div>
    `;
    
    const actionDiv = document.createElement('div');
    actionDiv.style.display = 'flex';
    actionDiv.style.gap = '0.5rem';
    actionDiv.style.marginLeft = '1rem';
    
    if (isPending) {
        const btnApprove = document.createElement('button');
        btnApprove.className = 'btn-primary btn-sm';
        btnApprove.textContent = 'Approve';
        btnApprove.onclick = () => approveReview(review);
        
        const btnReject = document.createElement('button');
        btnReject.className = 'btn-sm';
        btnReject.style.background = '#fee2e2';
        btnReject.style.color = '#991b1b';
        btnReject.style.border = 'none';
        btnReject.textContent = 'Reject';
        btnReject.onclick = () => rejectReview(review.id);
        
        actionDiv.appendChild(btnApprove);
        actionDiv.appendChild(btnReject);
    } else {
        const btnEdit = document.createElement('button');
        btnEdit.className = 'btn-sm';
        btnEdit.style.background = '#e5e7eb';
        btnEdit.style.color = '#374151';
        btnEdit.style.border = 'none';
        btnEdit.textContent = 'Edit';
        btnEdit.onclick = () => editApprovedReview(review);

        const btnDelete = document.createElement('button');
        btnDelete.className = 'btn-sm';
        btnDelete.style.background = '#fee2e2';
        btnDelete.style.color = '#991b1b';
        btnDelete.style.border = 'none';
        btnDelete.textContent = 'Delete';
        btnDelete.onclick = () => deleteApprovedReview(review.id);
        
        actionDiv.appendChild(btnEdit);
        actionDiv.appendChild(btnDelete);
    }
    
    card.appendChild(contentDiv);
    card.appendChild(actionDiv);
    return card;
}

async function approveReview(review) {
    if (!confirm('Approve this review for the homepage?')) return;
    try {
        const { id, ...dataToMove } = review;
        await setDoc(doc(db, "reviews", id), dataToMove);
        await deleteDoc(doc(db, "pending_reviews", id));
    } catch (err) {
        console.error('Error approving review:', err);
        alert('Failed to approve review.');
    }
}

async function rejectReview(id) {
    if (!confirm('Permanently delete this pending review?')) return;
    try {
        await deleteDoc(doc(db, "pending_reviews", id));
    } catch (err) {
        console.error('Error rejecting review:', err);
        alert('Failed to reject review.');
    }
}

async function editApprovedReview(review) {
    const newName = prompt('Edit customer name:', review.name || '');
    if (newName === null) return; // cancelled
    
    const newText = prompt('Edit review text:', review.text || '');
    if (newText === null) return; // cancelled
    
    if (newName.trim() !== review.name || newText.trim() !== review.text) {
        try {
            await updateDoc(doc(db, "reviews", review.id), { 
                name: newName.trim() || 'Anonymous',
                text: newText.trim()
            });
        } catch (err) {
            console.error('Error updating review:', err);
            alert('Failed to update review.');
        }
    }
}

async function deleteApprovedReview(id) {
    if (!confirm('Remove this review from the homepage?')) return;
    try {
        await deleteDoc(doc(db, "reviews", id));
    } catch (err) {
        console.error('Error deleting review:', err);
        alert('Failed to delete review.');
    }
}

// --- SEASONAL ORDERS LOGIC ---
let seasonalOrders = [];
let unsubscribeSeasonal = null;

// Small toast used by the gallery reorder (it was called without ever being defined: audit A3)
function showNotification(message, type = 'success') {
    let host = document.getElementById('admin-toast-host');
    if (!host) {
        host = document.createElement('div');
        host.id = 'admin-toast-host';
        host.style.cssText = 'position:fixed; bottom:1.25rem; left:50%; transform:translateX(-50%); z-index:5000; display:flex; flex-direction:column; gap:.5rem; pointer-events:none;';
        document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.textContent = message;
    el.style.cssText = `background:${type === 'error' ? '#b91c1c' : '#1f2937'}; color:#fff; padding:.6rem 1rem; border-radius:.5rem; font-size:.9rem; box-shadow:0 8px 24px rgba(0,0,0,.25);`;
    host.appendChild(el);
    setTimeout(() => el.remove(), type === 'error' ? 6000 : 3000);
}

function escapeHtml(unsafe) {
    if (!unsafe) return '';
    return String(unsafe)
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}

function loadSeasonalOrders() {
    const tableBody = document.getElementById('seasonal-table-body');
    const badge = document.getElementById('seasonal-badge');
    const campaignFilterEl = document.getElementById('seasonal-campaign-filter');

    if (!tableBody) return;

    if (campaignFilterEl && !campaignFilterEl.hasAttribute('data-listener')) {
        campaignFilterEl.addEventListener('change', () => renderSeasonalOrders());
        campaignFilterEl.setAttribute('data-listener', 'true');
    }

    if (unsubscribeSeasonal) unsubscribeSeasonal();

    const q = query(collection(db, "seasonal_orders"), orderBy("created_at", "desc"));
    unsubscribeSeasonal = onSnapshot(q, (snapshot) => {
        seasonalOrders = [];
        
        snapshot.forEach(doc => {
            seasonalOrders.push({ id: doc.id, ...doc.data() });
        });

        if (badge) {
            badge.textContent = seasonalOrders.length;
            badge.style.display = seasonalOrders.length > 0 ? 'inline-block' : 'none';
        }

        renderSeasonalOrders();
        updateStats(); // Updates revenue KPIs with latest seasonal order statuses
    }, (error) => {
        console.error("Error fetching seasonal orders:", error);
    });
}

function renderSeasonalOrders() {
    const tableBody = document.getElementById('seasonal-table-body');
    const emptyState = document.getElementById('seasonal-empty-state');
    if (!tableBody) return;
    
    tableBody.innerHTML = '';
    
    const filterVal = document.getElementById('seasonal-campaign-filter')?.value || 'all';
    
    const filteredOrders = seasonalOrders.filter(o => {
        if (filterVal === 'all') return true;
        if (filterVal === 'legacy') return !o.campaign_id;
        return o.campaign_id === filterVal;
    });

    if (filteredOrders.length === 0) {
        if (emptyState) emptyState.classList.remove('hidden');
        return;
    }
    
    if (emptyState) emptyState.classList.add('hidden');

    filteredOrders.forEach(o => {
        const dateStr = o.created_at ? new Date(o.created_at.seconds * 1000).toLocaleDateString() : 'N/A';
        const teacherNames = (o.teacher_names || []).join(', ');
        const status = o.status || 'PENDING_PAYMENT';
        
        const tr = document.createElement('tr');
        tr.style.cursor = 'pointer';
        tr.onmouseover = function () { this.style.backgroundColor = '#f3f4f6'; };
        tr.onmouseout = function () { this.style.backgroundColor = ''; };
        tr.onclick = () => openSeasonalModal(o.id);

        tr.innerHTML = `
            <td>${dateStr}</td>
            <td><strong>${escapeHtml(o.parent_name || 'Unknown')}</strong><br><small>${escapeHtml(o.parent_email || '')}</small></td>
            <td>${esc(o.num_sets)}</td>
            <td>${escapeHtml(teacherNames)}</td>
            <td>$${parseFloat(o.total_price || 0).toFixed(2)}</td>
            <td><span class="seasonal-tag status-${esc(status)}">${esc(status)}</span></td>
            <td><button class="btn-sm btn-view">Edit</button></td>
        `;
        
        tableBody.appendChild(tr);
    });
}

function openSeasonalModal(orderId) {
    const order = seasonalOrders.find(o => o.id === orderId);
    if (!order) return;
    
    document.getElementById('seasonal-edit-id').value = order.id;
    document.getElementById('seasonal-edit-parent-name').value = order.parent_name || '';
    document.getElementById('seasonal-edit-email').value = order.parent_email || '';
    document.getElementById('seasonal-edit-sets').value = order.num_sets || 1;
    document.getElementById('seasonal-edit-teachers').value = (order.teacher_names || []).join(', ');
    document.getElementById('seasonal-edit-total').value = parseFloat(order.total_price || 0).toFixed(2);
    document.getElementById('seasonal-edit-status').value = order.status || 'PENDING_PAYMENT';
    
    document.getElementById('seasonal-detail-modal').classList.remove('hidden');
}

// Modal wiring
document.getElementById('seasonal-detail-modal')?.querySelector('.close-modal')?.addEventListener('click', () => {
    document.getElementById('seasonal-detail-modal').classList.add('hidden');
});

document.getElementById('btn-save-seasonal')?.addEventListener('click', async () => {
    const id = document.getElementById('seasonal-edit-id').value;
    const parent_name = document.getElementById('seasonal-edit-parent-name').value;
    const email = document.getElementById('seasonal-edit-email').value;
    const sets = parseInt(document.getElementById('seasonal-edit-sets').value, 10) || 1;
    const teachersInput = document.getElementById('seasonal-edit-teachers').value;
    const teachers = teachersInput.split(',').map(t => t.trim()).filter(t => t);
    const total = parseFloat(document.getElementById('seasonal-edit-total').value) || 0;
    const status = document.getElementById('seasonal-edit-status').value;
    
    try {
        await updateDoc(doc(db, "seasonal_orders", id), {
            parent_name: parent_name,
            parent_email: email,
            num_sets: sets,
            teacher_names: teachers,
            total_price: total,
            status: status,
            updated_at: serverTimestamp()
        });
        document.getElementById('seasonal-detail-modal').classList.add('hidden');
    } catch(err) {
        console.error("Error saving seasonal order:", err);
        alert("Failed to save order updates.");
    }
});

document.getElementById('btn-delete-seasonal')?.addEventListener('click', async () => {
    const id = document.getElementById('seasonal-edit-id').value;
    if (confirm("Are you sure you want to delete this seasonal order?")) {
        try {
            await deleteDoc(doc(db, "seasonal_orders", id));
            document.getElementById('seasonal-detail-modal').classList.add('hidden');
        } catch(err) {
            console.error("Error deleting seasonal order:", err);
            alert("Failed to delete order.");
        }
    }
});
