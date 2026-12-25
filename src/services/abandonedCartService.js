const crypto = require('crypto');
const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');
const { toTimestampMs } = require('../utils/timestamps');
const { getResendApiKey, sendResendEmail } = require('../utils/mailer');
const { buildAbandonedCartTemplate } = require('../utils/emailTemplates');

const COLLECTION = 'abandoned_carts';
const DELAY_MS = Number(process.env.ABANDONED_CART_DELAY_MS) || 2 * 60 * 60 * 1000; // 2 hours
const MAX_AGE_MS = Number(process.env.ABANDONED_CART_MAX_AGE_HOURS || 48) * 60 * 60 * 1000;
const INTERVAL_MS = Number(process.env.ABANDONED_CART_INTERVAL_MS) || 15 * 60 * 1000; // check every 15 mins

let running = false;

const hashEmailDocId = (email) =>
  crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 32);

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email !== 'customer@example.com';

const saveCartCheckpoint = async ({ email, userName = '', userId = null, items = [], subtotalAmount = 0 }) => {
  const normalized = normalizeEmail(email);
  if (!isValidEmail(normalized)) return null;

  const cleanItems = (Array.isArray(items) ? items : [])
    .filter((i) => i && i.name)
    .slice(0, 20)
    .map((i) => ({
      productId: i.productId || i.id || '',
      name: String(i.name || '').slice(0, 120),
      price: Number(i.price) || 0,
      quantity: Math.max(1, parseInt(i.quantity, 10) || 1),
      size: String(i.size || '').slice(0, 20),
      color: String(i.color || '').slice(0, 40),
      img: String(i.img || i.imagePath || i.image || '').slice(0, 500)
    }));

  if (cleanItems.length === 0) return null;

  const db = getFirestore();
  const docId = hashEmailDocId(normalized);
  const now = new Date();
  const payload = {
    email: normalized,
    userName: String(userName || '').trim().slice(0, 80),
    userId: userId || null,
    items: cleanItems,
    subtotalAmount: Number(subtotalAmount) || 0,
    recovered: false,
    recoveryEmailSent: false,
    updatedAt: now
  };

  await db.collection(COLLECTION).doc(docId).set(payload, { merge: true });
  return { id: docId, ...payload };
};

const markCartRecovered = async (email) => {
  const normalized = normalizeEmail(email);
  if (!isValidEmail(normalized)) return;
  try {
    const db = getFirestore();
    const docRef = db.collection(COLLECTION).doc(hashEmailDocId(normalized));
    const snap = await docRef.get();
    if (snap.exists) {
      await docRef.update({ recovered: true, recoveredAt: new Date() });
    }
  } catch (err) {
    logger.warn(`[AbandonedCart] Could not mark recovered for ${normalized}: ${err.message}`);
  }
};

const hasCompletedRecentOrder = async (db, email, sinceMs) => {
  try {
    const snap = await db.collection('orders').where('userEmail', '==', email).get();
    for (const doc of snap.docs) {
      const order = doc.data();
      const createdMs = toTimestampMs(order.createdAt);
      const isCompleted =
        ['paid', 'completed'].includes(String(order.paymentStatus || '').toLowerCase()) ||
        (String(order.paymentMethod || '').toLowerCase() === 'cod' && order.orderStatus !== 'cancelled');
      if (isCompleted && createdMs >= sinceMs - 60 * 1000) {
        return true;
      }
    }
  } catch (err) {
    logger.warn(`[AbandonedCart] Recent order check failed for ${email}: ${err.message}`);
  }
  return false;
};

// Payzy gives us no webhook or status API, so a pending Payzy order may already be paid.
// Asking that customer to "complete the order" could make them pay twice.
const hasUnconfirmedPayzyOrder = async (db, email, sinceMs) => {
  const snap = await db.collection('orders').where('userEmail', '==', email).get();
  return snap.docs.some((doc) => {
    const order = doc.data();
    return String(order.paymentMethod || '').toLowerCase() === 'payzy' &&
      String(order.paymentStatus || '').toLowerCase() === 'pending' &&
      order.orderStatus !== 'cancelled' &&
      toTimestampMs(order.createdAt) >= sinceMs - 60 * 1000;
  });
};

const sendRecoveryEmail = async ({ email, customerName, items, subtotal }) => {
  const websiteLink = (process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const adminEmail = process.env.ADMIN_EMAIL || 'wevengase@gmail.com';
  const fromEmail = process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>';
  const fallbackFrom = process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev';

  const html = buildAbandonedCartTemplate(
    {
      customerName: customerName || 'there',
      customerEmail: email,
      items,
      subtotal,
      checkoutUrl: `${websiteLink}/checkout`
    },
    { websiteLink }
  );

  const { result } = await sendResendEmail(
    {
      to: email,
      replyTo: adminEmail,
      subject: 'Your Vengase pieces are waiting for you',
      html
    },
    { from: fromEmail, fallbackFrom, fallbackOnAnyError: false }
  );

  if (!result || result.error || !result.data?.id) {
    throw new Error(result?.error?.message || 'Resend failed to send recovery email');
  }
  return result.data.id;
};

const processAbandonedCarts = async (now = Date.now(), options = {}) => {
  if (running) return { skipped: true };
  if (!getResendApiKey()) return { skipped: true, reason: 'no_resend_key' };

  running = true;
  const delayMs = options.delayMs ?? DELAY_MS;
  const maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
  const summary = { checked: 0, sent: 0, skippedCompleted: 0, errors: 0 };

  try {
    const db = getFirestore();
    const sentEmailsThisRun = new Set();

    // 1. Check saved cart checkpoints
    try {
      const cartSnap = await db.collection(COLLECTION).where('recoveryEmailSent', '==', false).get();
      for (const doc of cartSnap.docs) {
        const entry = doc.data();
        if (entry.recovered) continue;
        const email = normalizeEmail(entry.email);
        if (!isValidEmail(email) || sentEmailsThisRun.has(email)) continue;

        const updatedMs = toTimestampMs(entry.updatedAt);
        const age = now - updatedMs;
        if (!updatedMs || age < delayMs || age > maxAgeMs) continue;

        summary.checked++;
        if (await hasCompletedRecentOrder(db, email, updatedMs)) {
          await doc.ref.update({ recovered: true, recoveredAt: new Date() });
          summary.skippedCompleted++;
          continue;
        }

        try {
          if (await hasUnconfirmedPayzyOrder(db, email, updatedMs)) continue;
          await sendRecoveryEmail({
            email,
            customerName: entry.userName,
            items: entry.items,
            subtotal: entry.subtotalAmount
          });
          await doc.ref.update({ recoveryEmailSent: true, recoveryEmailSentAt: new Date() });
          sentEmailsThisRun.add(email);
          summary.sent++;
        } catch (err) {
          summary.errors++;
          logger.warn(`[AbandonedCart] Recovery email failed for ${email}: ${err.message}`);
        }
      }
    } catch (cartErr) {
      logger.warn(`[AbandonedCart] Cart checkpoint scan failed: ${cartErr.message}`);
    }

    // 2. Check unpaid pending online orders (customer reached payment gateway and dropped off)
    try {
      const orderSnap = await db.collection('orders').where('paymentStatus', '==', 'pending').get();
      for (const doc of orderSnap.docs) {
        const order = doc.data();
        const method = String(order.paymentMethod || '').toLowerCase();
        // Payzy is left out on purpose: see hasUnconfirmedPayzyOrder.
        if (!['onepay', 'mintpay', 'card'].includes(method)) continue;
        if (order.orderStatus === 'cancelled' || order.abandonedCartEmailSent === true) continue;

        const email = normalizeEmail(order.userEmail);
        if (!isValidEmail(email) || sentEmailsThisRun.has(email)) continue;

        const createdMs = toTimestampMs(order.createdAt);
        const age = now - createdMs;
        if (!createdMs || age < delayMs || age > maxAgeMs) continue;

        summary.checked++;
        if (await hasCompletedRecentOrder(db, email, createdMs)) {
          await doc.ref.update({ abandonedCartEmailSent: true, abandonedCartSkippedReason: 'completed_other_order' });
          summary.skippedCompleted++;
          continue;
        }

        try {
          if (await hasUnconfirmedPayzyOrder(db, email, createdMs)) continue;
          await sendRecoveryEmail({
            email,
            customerName: order.userName,
            items: order.items || [],
            subtotal: order.subtotalAmount || order.totalAmount || 0
          });
          await doc.ref.update({ abandonedCartEmailSent: true, abandonedCartEmailSentAt: new Date() });
          sentEmailsThisRun.add(email);
          summary.sent++;
        } catch (err) {
          summary.errors++;
          logger.warn(`[AbandonedCart] Unpaid order recovery failed for ${order.orderId || doc.id}: ${err.message}`);
        }
      }
    } catch (orderErr) {
      logger.warn(`[AbandonedCart] Pending order scan failed: ${orderErr.message}`);
    }

    if (summary.checked > 0) {
      logger.info(`[AbandonedCart] Sweep complete: ${JSON.stringify(summary)}`);
    }
    return summary;
  } finally {
    running = false;
  }
};

const startAbandonedCartScheduler = () => {
  if (!getResendApiKey()) {
    logger.warn('[AbandonedCart] RESEND_API_KEY not configured; recovery scheduler not started');
    return null;
  }
  logger.info(`[AbandonedCart] Scheduler active (checks every ${Math.round(INTERVAL_MS / 60000)}m, delay ${Math.round(DELAY_MS / 3600000)}h)`);
  const timer = setInterval(() => {
    processAbandonedCarts().catch((err) => logger.error('[AbandonedCart] Scheduled run error:', err));
  }, INTERVAL_MS);
  timer.unref();
  return timer;
};

module.exports = {
  saveCartCheckpoint,
  markCartRecovered,
  processAbandonedCarts,
  startAbandonedCartScheduler,
  DELAY_MS
};
