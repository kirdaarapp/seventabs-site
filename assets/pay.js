// 7tabs.org/pay — pay for SevenTabs by bank transfer from the website.
//
// Same payment flow as the app's Billing screen (lib/features/cloud/
// billing_screen.dart + cloud_auth_repository.dart), nothing new on the
// server:
//   1. sign in exactly like the app: password (with the same 3-wrong-
//      passwords lockout RPCs) + the emailed 8-digit code;
//   2. read the Owner's own company (RLS: only their own row);
//   3. upload the receipt to the private 'payment-proofs' bucket under
//      '<company_id>/…' (same path rule as the app);
//   4. call the existing submit-payment-proof Edge Function, which checks
//      Owner + company again, records the submission and sends the
//      customer + admin emails. Activation stays manual in Platform Admin.
// It never claims active_device_sessions (so the app on the phone/PC is
// NOT signed out), keeps the session only in memory, and signs out with
// scope=local (this browser only) when done.

const SUPABASE_URL = 'https://kamjtddqgofuasublpwc.supabase.co';
const ANON = 'sb_publishable_25vQKsEQqDUEjEkuglU1Rg_GzEW9S3a';
const AR = document.documentElement.lang === 'ar';
const L = (en, ar) => (AR ? ar : en);
const $ = (id) => document.getElementById(id);

// Same prices as the app; QAR is pegged at 3.64 per US dollar.
const PLANS = {
  monthly: { usd: '$19', qar: '69.16', en: 'Monthly', ar: 'شهري', per: L('per month', 'شهريًا') },
  yearly: { usd: '$199', qar: '724.36', en: 'Yearly', ar: 'سنوي', per: L('per year · save $29', 'سنويًا · وفّر 29$') },
  lifetime: { usd: '$699', qar: '2,544.36', en: 'Lifetime', ar: 'مدى الحياة', per: L('pay once', 'دفعة واحدة') },
};

let session = null; // { access_token, user }
let company = null; // companies row
let plan = 'yearly';

function headers(token, extra) {
  return Object.assign({ apikey: ANON, Authorization: `Bearer ${token || ANON}` }, extra || {});
}
async function api(path, { method = 'GET', token, body, extra } = {}) {
  const res = await fetch(SUPABASE_URL + path, {
    method,
    headers: headers(token, body !== undefined && !(body instanceof Blob) ? { 'Content-Type': 'application/json', ...extra } : extra),
    body: body === undefined ? undefined : (body instanceof Blob ? body : JSON.stringify(body)),
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty body */ }
  return { ok: res.ok, status: res.status, data };
}
function show(step) {
  for (const s of ['stepLogin', 'stepCode', 'stepPay', 'stepDone']) $(s).hidden = s !== step;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function setMsg(id, text, good) {
  const el = $(id);
  el.textContent = text || '';
  el.className = 'pay-msg' + (text ? (good ? ' good' : ' bad') : '');
}
function busy(btn, on) {
  btn.disabled = on;
  btn.classList.toggle('busy', on);
}
const emailOf = () => $('email').value.trim();

// ---- 1. Password (same lockout rules as the app) ----
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = emailOf();
  const norm = email.toLowerCase();
  const btn = $('loginBtn');
  setMsg('loginMsg', '');
  busy(btn, true);
  try {
    const locked = await api('/rest/v1/rpc/is_login_locked', { method: 'POST', body: { p_email: norm } });
    if (locked.ok && locked.data === true) {
      setMsg('loginMsg', L('This account is locked after 3 wrong passwords. Open the app and use "Forgot password" to unlock it.',
        'هذا الحساب مقفل بعد 3 محاولات خاطئة. افتح التطبيق واستخدم «نسيت كلمة المرور» لفتحه.'));
      return;
    }
    const r = await api('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: $('password').value } });
    if (!r.ok) {
      const c = await api('/rest/v1/rpc/record_login_failure', { method: 'POST', body: { p_email: norm } });
      const n = c.ok ? Number(c.data) : 0;
      setMsg('loginMsg', n >= 3
        ? L('Too many wrong passwords. The account is now locked: open the app and use "Forgot password".',
          'محاولات خاطئة كثيرة. تم قفل الحساب: افتح التطبيق واستخدم «نسيت كلمة المرور».')
        : L('Wrong email or password. Use the same email and password as the app.',
          'البريد أو كلمة المرور غير صحيحة. استخدم نفس بيانات التطبيق.'));
      return;
    }
    const pw = r.data.access_token;
    await api('/rest/v1/rpc/clear_login_lockout', { method: 'POST', token: pw, body: {} });
    // The password session was only the first step: end it (this browser only).
    await api('/auth/v1/logout?scope=local', { method: 'POST', token: pw });
    const otp = await api('/auth/v1/otp', { method: 'POST', body: { email, create_user: false } });
    if (!otp.ok) {
      setMsg('loginMsg', L('Could not send the code. Wait a minute and try again.', 'تعذّر إرسال الرمز. انتظر دقيقة وحاول مرة أخرى.'));
      return;
    }
    $('codeEmail').textContent = email;
    show('stepCode');
    $('code').focus();
  } catch (_) {
    setMsg('loginMsg', L('No connection. Check your internet and try again.', 'لا يوجد اتصال. تحقق من الإنترنت وحاول مرة أخرى.'));
  } finally {
    busy(btn, false);
  }
});

// ---- 2. Emailed code ----
$('codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('codeBtn');
  setMsg('codeMsg', '');
  busy(btn, true);
  try {
    const token = $('code').value.replace(/\s+/g, '');
    const r = await api('/auth/v1/verify', { method: 'POST', body: { type: 'email', email: emailOf(), token } });
    if (!r.ok || !r.data || !r.data.access_token) {
      setMsg('codeMsg', L('That code is wrong or has expired. Check the latest email, or tap "Send a new code".',
        'الرمز غير صحيح أو انتهت صلاحيته. تحقق من آخر رسالة، أو اضغط «أرسل رمزًا جديدًا».'));
      return;
    }
    session = r.data;
    await loadCompany();
  } catch (_) {
    setMsg('codeMsg', L('No connection. Check your internet and try again.', 'لا يوجد اتصال. تحقق من الإنترنت وحاول مرة أخرى.'));
  } finally {
    busy(btn, false);
  }
});
$('resend').addEventListener('click', async () => {
  const r = await api('/auth/v1/otp', { method: 'POST', body: { email: emailOf(), create_user: false } }).catch(() => ({ ok: false }));
  setMsg('codeMsg', r.ok ? L('A new code is on its way.', 'تم إرسال رمز جديد.') : L('Please wait a minute before asking again.', 'انتظر دقيقة قبل الطلب مرة أخرى.'), r.ok);
});
$('backToLogin').addEventListener('click', () => show('stepLogin'));

// ---- 3. Company + plan + bank details ----
function fmtDate(s) {
  if (!s) return '';
  try { return new Date(s).toLocaleDateString(AR ? 'ar' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); } catch (_) { return ''; }
}
async function loadCompany() {
  const uid = session.user.id;
  const m = await api(`/rest/v1/company_members?select=role,company_id,companies(id,name,subscription_status,trial_ends_at,current_period_end,subscription_plan,billing_company_name,billing_address)&user_id=eq.${encodeURIComponent(uid)}&limit=1`, { token: session.access_token });
  const row = m.ok && Array.isArray(m.data) ? m.data[0] : null;
  if (!row || !row.companies) {
    setMsg('codeMsg', L('This email is not linked to a SevenTabs company yet. Create your company in the app first.',
      'هذا البريد غير مرتبط بشركة في SevenTabs. أنشئ شركتك في التطبيق أولًا.'));
    await signOut();
    return;
  }
  if (row.role !== 'owner') {
    setMsg('codeMsg', L('Only the company owner can pay. Please ask your owner to sign in here.',
      'الدفع متاح لمالك الشركة فقط. اطلب من المالك تسجيل الدخول هنا.'));
    await signOut();
    return;
  }
  company = row.companies;
  $('coName').textContent = company.name;
  let status = '';
  const st = company.subscription_status;
  if (company.subscription_plan === 'lifetime' && st === 'active') status = L('You have Lifetime. Nothing more to pay.', 'لديك اشتراك مدى الحياة. لا يلزم أي دفع.');
  else if (st === 'active' && company.current_period_end) status = L(`Active until ${fmtDate(company.current_period_end)}`, `فعّال حتى ${fmtDate(company.current_period_end)}`);
  else if (st === 'trialing' && company.trial_ends_at && new Date(company.trial_ends_at) < new Date()) status = L(`Free trial ended ${fmtDate(company.trial_ends_at)}`, `انتهت التجربة المجانية في ${fmtDate(company.trial_ends_at)}`);
  else if (st === 'trialing' && company.trial_ends_at) status = L(`Free trial ends ${fmtDate(company.trial_ends_at)}`, `تنتهي التجربة المجانية في ${fmtDate(company.trial_ends_at)}`);
  else if (company.trial_ends_at || company.current_period_end) status = L('Not active. Pay to unlock everything again.', 'غير فعّال. ادفع لإعادة تفعيل كل المزايا.');
  $('coStatus').textContent = status;
  $('billName').value = company.billing_company_name || company.name || '';
  $('billAddr').value = company.billing_address || '';
  if (['monthly', 'yearly', 'lifetime'].includes(company.subscription_plan)) plan = company.subscription_plan;
  const lifetimeActive = company.subscription_plan === 'lifetime' && st === 'active';
  $('payBody').hidden = lifetimeActive;
  $('lifetimeNote').hidden = !lifetimeActive;

  // Last submission, so nobody pays twice by mistake.
  const s = await api(`/rest/v1/payment_proof_submissions?select=plan,status,created_at&company_id=eq.${encodeURIComponent(company.id)}&order=created_at.desc&limit=1`, { token: session.access_token });
  const last = s.ok && Array.isArray(s.data) ? s.data[0] : null;
  $('lastPending').hidden = !(last && last.status === 'pending');
  if (last && last.status === 'pending') {
    $('lastPending').textContent = L(
      `We already have your ${PLANS[last.plan] ? PLANS[last.plan].en : ''} payment from ${fmtDate(last.created_at)} and we're checking it. You don't need to pay again.`,
      `وصلتنا دفعتك (${PLANS[last.plan] ? PLANS[last.plan].ar : ''}) بتاريخ ${fmtDate(last.created_at)} ونحن نراجعها. لا داعي للدفع مرة أخرى.`);
  }
  renderPlan();
  show('stepPay');
}
function reference() {
  const co = (company && company.name ? company.name : '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'SEVENTABS';
  return `${co}-${plan.toUpperCase()}`;
}
function renderPlan() {
  document.querySelectorAll('.plan').forEach((b) => {
    const on = b.dataset.plan === plan;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const p = PLANS[plan];
  $('amountQar').textContent = `${p.qar} QAR`;
  $('amountUsd').textContent = `(${p.usd})`;
  $('ref').textContent = reference();
}
document.querySelectorAll('.plan').forEach((b) => b.addEventListener('click', () => { plan = b.dataset.plan; renderPlan(); }));
document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
  const src = $(b.dataset.copy);
  const text = src.dataset.raw || src.textContent.trim();
  try { await navigator.clipboard.writeText(text); } catch (_) {
    const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); } catch (__) { /* ignore */ } t.remove();
  }
  const old = b.textContent; b.textContent = L('Copied', 'تم النسخ'); setTimeout(() => { b.textContent = old; }, 1400);
}));

// ---- 4. Receipt + submit (the app's own Edge Function) ----
const OK_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
$('receipt').addEventListener('change', () => {
  const f = $('receipt').files[0];
  $('receiptName').textContent = f ? f.name : L('Tap to add a photo or PDF of the transfer receipt', 'اضغط لإضافة صورة أو PDF لإيصال التحويل');
});
$('payForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('payBtn');
  setMsg('payMsg', '');
  const f = $('receipt').files[0];
  const billName = $('billName').value.trim();
  const billAddr = $('billAddr').value.trim();
  if (!f) { setMsg('payMsg', L('Please add the transfer receipt (photo or PDF).', 'يرجى إضافة إيصال التحويل (صورة أو PDF).')); return; }
  if (!OK_TYPES[f.type]) { setMsg('payMsg', L('The receipt must be a JPG, PNG or PDF file.', 'يجب أن يكون الإيصال بصيغة JPG أو PNG أو PDF.')); return; }
  if (f.size > 10 * 1024 * 1024) { setMsg('payMsg', L('The file is too big (max 10 MB).', 'الملف كبير جدًا (الحد 10 ميغابايت).')); return; }
  if (!billName || !billAddr) { setMsg('payMsg', L('Please fill in the company name and address for the invoice.', 'يرجى إدخال اسم الشركة والعنوان للفاتورة.')); return; }
  busy(btn, true);
  try {
    const path = `${company.id}/${Date.now()}000.${OK_TYPES[f.type]}`;
    const up = await api(`/storage/v1/object/payment-proofs/${path}`, {
      method: 'POST', token: session.access_token, body: f, extra: { 'Content-Type': f.type, 'x-upsert': 'false' },
    });
    if (!up.ok) {
      setMsg('payMsg', up.status === 401 || up.status === 403
        ? L('Your sign-in has expired. Please reload the page and sign in again.', 'انتهت صلاحية الدخول. أعد تحميل الصفحة وسجّل الدخول مرة أخرى.')
        : L('Could not upload the receipt. Please try again.', 'تعذّر رفع الإيصال. حاول مرة أخرى.'));
      return;
    }
    const note = `${L('Paid from website', 'دفع من الموقع')} · ${L('Reference', 'المرجع')}: ${reference()}` + ($('note').value.trim() ? ` · ${$('note').value.trim()}` : '');
    const r = await api('/functions/v1/submit-payment-proof', {
      method: 'POST', token: session.access_token,
      body: { companyId: company.id, plan, billingCompanyName: billName, billingAddress: billAddr, note: note.slice(0, 500), attachmentPath: path },
    });
    if (!r.ok || (r.data && r.data.error)) {
      setMsg('payMsg', (r.data && r.data.error) || L('Something went wrong. Please try again, or email support@7tabs.org.', 'حدث خطأ. حاول مرة أخرى أو راسل support@7tabs.org.'));
      return;
    }
    $('doneEmail').textContent = session.user.email || emailOf();
    await signOut();
    show('stepDone');
  } catch (_) {
    setMsg('payMsg', L('No connection. Check your internet and try again.', 'لا يوجد اتصال. تحقق من الإنترنت وحاول مرة أخرى.'));
  } finally {
    busy(btn, false);
  }
});

async function signOut() {
  if (session) {
    const t = session.access_token;
    session = null;
    // scope=local: only this browser. The app stays signed in.
    try { await api('/auth/v1/logout?scope=local', { method: 'POST', token: t }); } catch (_) { /* ignore */ }
  }
}
$('signOutLink').addEventListener('click', async (e) => { e.preventDefault(); await signOut(); company = null; $('password').value = ''; $('code').value = ''; show('stepLogin'); });
