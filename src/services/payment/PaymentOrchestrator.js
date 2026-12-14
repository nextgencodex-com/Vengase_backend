const crypto = require('crypto');
const { getFirestore } = require('../../../config/firebase');
const Order = require('../../models/Order');
const logger = require('../../utils/logger');
const { sendOrderConfirmationEmails } = require('../../utils/emailService');
const { BadRequestError, ConflictError, NotFoundError } = require('../../utils/AppError');

const safeEqual = (a, b) => {
  const strA = String(a ?? '');
  const strB = String(b ?? '');
  if (!strA || !strB) return false;
  const bufA = Buffer.from(strA, 'utf8');
  const bufB = Buffer.from(strB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const normalizeOrderId = (value) => {
  if (value === undefined || value === null) return '';
  try {
    return decodeURIComponent(String(value)).replace(/\0/g, '').trim();
  } catch (_) {
    return String(value).replace(/\0/g, '').trim();
  }
};

const asCleanString = (value, fallback = '') => {
  const cleaned = String(value ?? '').trim();
  return cleaned.length > 0 ? cleaned : fallback;
};

const extractClientIp = (req) => {
  const rawIp = String(
    req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() ||
    req?.socket?.remoteAddress ||
    '127.0.0.1'
  ).trim();
  return rawIp.replace(/^::ffff:/i, '') || '127.0.0.1';
};

const appendAttemptId = (existingIds, legacySingleId, nextId) => {
  const base = Array.isArray(existingIds)
    ? existingIds
    : (legacySingleId ? [legacySingleId] : []);
  return Array.from(new Set([...base, nextId].filter(Boolean)));
};

const isOrderTerminalUnpayable = (order) => (
  ['paid', 'completed', 'refunded'].includes(order?.paymentStatus) ||
  order?.orderStatus === 'cancelled'
);

/**
 * Shared payability guard across all payment gateways.
 * Enforces existence, gateway method match (when required), unpaid/non-cancelled state,
 * and positive server-side order total.
 */
const assertOrderPayable = (order, options = {}) => {
  const {
    expectedMethod = null,
    requireMethodMatch = false,
    notFoundMessage = 'Order not found',
    wrongMethodMessage = 'Order payment method mismatch',
    notPayableMessage = 'Order is not payable',
    invalidAmountMessage = 'Invalid order amount'
  } = options;

  if (!order) {
    throw new NotFoundError(notFoundMessage);
  }

  if (expectedMethod) {
    if (requireMethodMatch && order.paymentMethod !== expectedMethod) {
      throw new NotFoundError(notFoundMessage);
    }
    if (!requireMethodMatch && order.paymentMethod && order.paymentMethod !== expectedMethod) {
      throw new BadRequestError(wrongMethodMessage);
    }
  }

  if (isOrderTerminalUnpayable(order)) {
    throw new ConflictError(notPayableMessage);
  }

  const amount = Number(order.totalAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestError(invalidAmountMessage);
  }

  return amount;
};

/**
 * Fail-closed metadata persistence so paid callbacks/returns can always verify against stored gateway IDs.
 */
const persistPaymentMetaOrThrow = async (orderId, paymentMeta, extraFields = {}, failureMessage = 'Failed to persist payment session') => {
  try {
    if (typeof Order.updatePaymentMeta === 'function') {
      await Order.updatePaymentMeta(orderId, paymentMeta, extraFields);
    } else {
      const db = getFirestore();
      let orderRef = db.collection('orders').doc(orderId);
      const doc = await orderRef.get();
      if (!doc.exists) {
        const snap = await db.collection('orders').where('orderId', '==', orderId).limit(1).get();
        if (!snap.empty) orderRef = snap.docs[0].ref;
      }
      await orderRef.update({ ...extraFields, paymentMeta });
    }
  } catch (metaErr) {
    logger.error(`Could not persist paymentMeta for order ${orderId}: ${metaErr.message}`);
    const err = new Error(failureMessage);
    err.statusCode = 500;
    err.isOperational = true;
    throw err;
  }
};

/**
 * Idempotent paid settlement + best-effort confirmation email dispatch.
 */
const settlePaidOrder = async (orderId, gatewayLabel) => {
  await Order.markPaymentPaid(orderId);
  logger.info(`${gatewayLabel} Order ${orderId} payment marked as PAID and CONFIRMED`);

  let emails = null;
  try {
    emails = await sendOrderConfirmationEmails(orderId);
  } catch (err) {
    logger.error(`[${gatewayLabel}] Error sending confirmation email:`, err);
  }

  return {
    payment_status: 'paid',
    ...(emails?.success === false ? { emails_pending: true } : {})
  };
};

const failOrderPayment = async (orderId, gatewayLabel, detail = '') => {
  await Order.markPaymentFailed(orderId);
  logger.info(`${gatewayLabel} Order ${orderId} payment marked as FAILED${detail ? ` (${detail})` : ''}`);
  return { payment_status: 'failed' };
};

module.exports = {
  safeEqual,
  normalizeOrderId,
  asCleanString,
  extractClientIp,
  appendAttemptId,
  isOrderTerminalUnpayable,
  assertOrderPayable,
  persistPaymentMetaOrThrow,
  settlePaidOrder,
  failOrderPayment
};
