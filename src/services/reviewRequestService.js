const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');
const { toTimestampMs } = require('../utils/timestamps');
const { getResendApiKey, sendResendEmail } = require('../utils/mailer');
const { buildReviewRequestTemplate } = require('../utils/emailTemplates');

const AUTO_DELAY_DAYS = Number(process.env.REVIEW_REQUEST_DELAY_DAYS || 3);
const AUTO_MAX_AGE_DAYS = Number(process.env.REVIEW_REQUEST_MAX_AGE_DAYS || 30);
const SCHEDULER_INTERVAL_MS = Number(process.env.REVIEW_REQUEST_INTERVAL_MS) || 6 * 60 * 60 * 1000; // every 6 hours
const EMAIL_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000; // never email same customer more than once in 14 days

let schedulerRunning = false;

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

const isValidEmail = (email) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
  email !== 'customer@example.com' &&
  !email.endsWith('@example.com');

const isGiftCardItem = (item) => {
  if (!item || typeof item !== 'object') return false;
  const cat = String(item.category || '').toLowerCase();
  const sub = String(item.subcategory || '').toLowerCase();
  const name = String(item.name || '').toLowerCase();
  return (
    item.isGiftCard === true ||
    item.type === 'gift-card' ||
    cat.includes('gift') ||
    sub.includes('gift') ||
    name.includes('gift card')
  );
};

const extractReviewableItems = (items) => {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || isGiftCardItem(item)) continue;
    const productId = String(item.productId || item.id || '').trim();
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    out.push({
      productId,
      name: String(item.name || 'Vengase Piece').slice(0, 140),
      size: item.size || '',
      color: item.color || item.selectedColor || '',
      img: item.img || item.imagePath || item.image || ''
    });
  }
  return out;
};

const isOrderEligible = (order, { includeConfirmedPaid = true } = {}) => {
  if (!order || typeof order !== 'object') return false;
  if (order.reviewRequestSent === true) return false;

  const orderStatus = String(order.orderStatus || '').trim().toLowerCase();
  const paymentStatus = String(order.paymentStatus || '').trim().toLowerCase();
  const paymentMethod = String(order.paymentMethod || '').trim().toLowerCase();

  if (orderStatus === 'cancelled') return false;
  if (['failed', 'cancelled', 'refunded'].includes(paymentStatus)) return false;

  if (orderStatus === 'delivered' || orderStatus === 'completed') {
    return true;
  }

  if (!includeConfirmedPaid) return false;

  if (orderStatus === 'shipped') return true;
  if (['paid', 'completed'].includes(paymentStatus)) return true;
  if (paymentMethod === 'cod' && ['confirmed', 'processing'].includes(orderStatus)) return true;

  return false;
};

const findEligibleOrdersForReviewRequest = async ({
  includeConfirmedPaid = true,
  onlyDeliveredOlderThanDays = null,
  maxAgeDays = null,
  limit = 50,
  now = Date.now()
} = {}) => {
  const db = getFirestore();
  const websiteLink = (process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const safeLimit = Math.min(Math.max(1, parseInt(limit, 10) || 50), 200);

  const ordersSnap = await db.collection('orders').get();
  const allDocs = [];
  const recentlyEmailedCustomers = new Set();

  ordersSnap.forEach((doc) => {
    const data = doc.data() || {};
    const email = normalizeEmail(data.userEmail);
    if (data.reviewRequestSent === true && email) {
      const sentMs = toTimestampMs(data.reviewRequestSentAt);
      if (sentMs && now - sentMs < EMAIL_COOLDOWN_MS) {
        recentlyEmailedCustomers.add(email);
      }
    }
    allDocs.push({ doc, data });
  });

  // Sort newest first so repeat buyers get asked about their most recent piece
  allDocs.sort((a, b) => toTimestampMs(b.data.createdAt) - toTimestampMs(a.data.createdAt));

  const seenEmails = new Set();
  const eligible = [];

  for (const { doc, data } of allDocs) {
    if (eligible.length >= safeLimit) break;

    const email = normalizeEmail(data.userEmail);
    if (!isValidEmail(email)) continue;
    if (seenEmails.has(email) || recentlyEmailedCustomers.has(email)) continue;

    if (!isOrderEligible(data, { includeConfirmedPaid })) continue;

    if (onlyDeliveredOlderThanDays !== null) {
      const refMs = toTimestampMs(data.deliveredAt || data.updatedAt || data.createdAt);
      if (!refMs) continue;
      const ageMs = now - refMs;
      const minMs = Number(onlyDeliveredOlderThanDays) * 24 * 60 * 60 * 1000;
      const maxMs = Number(maxAgeDays || AUTO_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000;
      if (ageMs < minMs || ageMs > maxMs) continue;
    }

    const reviewableItems = extractReviewableItems(data.items);
    if (reviewableItems.length === 0) continue;

    seenEmails.add(email);
    eligible.push({
      docRef: doc.ref,
      orderId: data.orderId || doc.id,
      email,
      customerName: data.userName || email.split('@')[0],
      orderStatus: data.orderStatus || 'confirmed',
      paymentStatus: data.paymentStatus || 'pending',
      createdAt: data.createdAt || null,
      items: reviewableItems.map((item) => ({
        ...item,
        reviewUrl: `${websiteLink}/product/${encodeURIComponent(item.productId)}#reviews-heading`
      }))
    });
  }

  return eligible;
};

const sendSingleReviewRequestEmail = async ({ email, customerName, orderId, items, promoCode = '' }) => {
  const websiteLink = (process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const adminEmail = process.env.ADMIN_EMAIL || 'wevengase@gmail.com';
  const fromEmail = process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>';
  const fallbackFrom = process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev';

  const html = buildReviewRequestTemplate(
    {
      customerName,
      customerEmail: email,
      orderId,
      items,
      promoCode
    },
    { websiteLink }
  );

  const firstItemName = items[0]?.name ? ` (${items[0].name})` : '';
  const subject = `How did your Vengase order fit?${firstItemName}`.slice(0, 120);

  const { result } = await sendResendEmail(
    {
      to: email,
      replyTo: adminEmail,
      subject,
      html
    },
    { from: fromEmail, fallbackFrom, fallbackOnAnyError: false }
  );

  if (!result || result.error || !result.data?.id) {
    throw new Error(result?.error?.message || 'Resend failed to send review request email');
  }

  return result.data.id;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runReviewRequestCampaign = async ({
  dryRun = true,
  limit = 50,
  includeConfirmedPaid = true,
  promoCode = '',
  onlyDeliveredOlderThanDays = null,
  maxAgeDays = null,
  paceMs = 150,
  now = Date.now()
} = {}) => {
  const eligible = await findEligibleOrdersForReviewRequest({
    includeConfirmedPaid,
    onlyDeliveredOlderThanDays,
    maxAgeDays,
    limit,
    now
  });

  const publicRecipients = eligible.map(({ docRef: _ref, ...rest }) => ({
    ...rest,
    itemCount: rest.items.length
  }));

  if (dryRun) {
    return {
      dryRun: true,
      eligibleCount: publicRecipients.length,
      sent: 0,
      failed: 0,
      recipients: publicRecipients
    };
  }

  if (!getResendApiKey()) {
    throw new Error('RESEND_API_KEY is not configured on the backend');
  }

  let sent = 0;
  let failed = 0;
  const errors = [];

  for (const target of eligible) {
    try {
      const messageId = await sendSingleReviewRequestEmail({
        email: target.email,
        customerName: target.customerName,
        orderId: target.orderId,
        items: target.items,
        promoCode
      });

      await target.docRef.update({
        reviewRequestSent: true,
        reviewRequestSentAt: new Date(),
        reviewRequestMessageId: messageId
      });

      sent++;
      if (paceMs > 0 && sent < eligible.length) {
        await sleep(paceMs);
      }
    } catch (err) {
      failed++;
      errors.push({ orderId: target.orderId, email: target.email, error: err.message });
      logger.warn(`[ReviewRequest] Failed for order ${target.orderId} (${target.email}): ${err.message}`);
    }
  }

  logger.info(`[ReviewRequest] Campaign finished: eligible=${eligible.length}, sent=${sent}, failed=${failed}`);
  return {
    dryRun: false,
    eligibleCount: eligible.length,
    sent,
    failed,
    recipients: publicRecipients,
    errors
  };
};

const processScheduledReviewRequests = async (now = Date.now()) => {
  if (schedulerRunning) return { skipped: true };
  if (!getResendApiKey()) return { skipped: true, reason: 'no_resend_key' };

  schedulerRunning = true;
  try {
    return await runReviewRequestCampaign({
      dryRun: false,
      limit: 25,
      includeConfirmedPaid: false,
      onlyDeliveredOlderThanDays: AUTO_DELAY_DAYS,
      maxAgeDays: AUTO_MAX_AGE_DAYS,
      now
    });
  } finally {
    schedulerRunning = false;
  }
};

const startReviewRequestScheduler = () => {
  if (!getResendApiKey()) {
    logger.warn('[ReviewRequest] RESEND_API_KEY not configured; post-delivery scheduler not started');
    return null;
  }
  logger.info(
    `[ReviewRequest] Post-delivery scheduler active (checks every ${Math.round(SCHEDULER_INTERVAL_MS / 3600000)}h, sends ${AUTO_DELAY_DAYS}d after delivery)`
  );
  const timer = setInterval(() => {
    processScheduledReviewRequests().catch((err) =>
      logger.error('[ReviewRequest] Scheduled run error:', err)
    );
  }, SCHEDULER_INTERVAL_MS);
  timer.unref();
  return timer;
};

module.exports = {
  extractReviewableItems,
  isOrderEligible,
  findEligibleOrdersForReviewRequest,
  runReviewRequestCampaign,
  processScheduledReviewRequests,
  startReviewRequestScheduler
};
