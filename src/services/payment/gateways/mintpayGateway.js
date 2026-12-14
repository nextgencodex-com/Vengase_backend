const axios = require('axios');
const Order = require('../../../models/Order');
const logger = require('../../../utils/logger');
const { sendOrderConfirmationEmails } = require('../../../utils/emailService');
const { toDate } = require('../../../utils/timestamps');
const { AppError, BadRequestError, NotFoundError } = require('../../../utils/AppError');
const {
  normalizeOrderId,
  asCleanString,
  extractClientIp,
  appendAttemptId,
  assertOrderPayable,
  persistPaymentMetaOrThrow,
  settlePaidOrder
} = require('../PaymentOrchestrator');

const getMintpayConfig = () => ({
  merchantId: String(process.env.MINTPAY_MERCHANT_ID || '').trim(),
  apiToken: String(process.env.MINTPAY_API_TOKEN || '').trim(),
  baseUrl: String(process.env.MINTPAY_API_BASE_URL || 'https://app.mintpay.lk').trim().replace(/\/+$/, '')
});

const formatMintpayDate = (d = new Date()) => {
  const date = toDate(d) || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const extractMintpayErrorMessage = (data) => {
  if (!data) return null;
  if (data.errors && typeof data.errors === 'object') {
    const errParts = [];
    for (const [field, val] of Object.entries(data.errors)) {
      if (Array.isArray(val)) {
        errParts.push(`${field}: ${val.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)).join(', ')}`);
      } else if (typeof val === 'object') {
        errParts.push(`${field}: ${JSON.stringify(val)}`);
      } else {
        errParts.push(`${field}: ${val}`);
      }
    }
    if (errParts.length > 0) return errParts.join('; ');
  }
  if (data.message && data.message !== 'client side error') return data.message;
  if (data.data && typeof data.data === 'string') return data.data;
  return data.error || data.message || null;
};

const getStoredMintpayPurchaseId = (order) => String(
  order?.paymentMeta?.mintpay_purchase_id || order?.paymentMeta?.purchase_id || ''
).trim();

const getStoredMintpayPurchaseIds = (order, preferredPurchaseId = '') => {
  const latestId = getStoredMintpayPurchaseId(order);
  const rawList = Array.isArray(order?.paymentMeta?.mintpay_purchase_ids)
    ? order.paymentMeta.mintpay_purchase_ids
    : (latestId ? [latestId] : []);
  const knownIds = Array.from(
    new Set(rawList.map((id) => String(id || '').trim()).filter(Boolean))
  );
  if (latestId && !knownIds.includes(latestId)) {
    knownIds.push(latestId);
  }
  const preferred = String(preferredPurchaseId || '').trim();
  const ordered = [
    ...(preferred && knownIds.includes(preferred) ? [preferred] : []),
    latestId,
    ...knownIds
  ].filter(Boolean);
  return Array.from(new Set(ordered));
};

const generateMintpayCheckout = async ({ orderId, customerDetails, req }) => {
  const config = getMintpayConfig();
  if (!config.merchantId || !config.apiToken) {
    logger.error('Mintpay config missing: MINTPAY_MERCHANT_ID and MINTPAY_API_TOKEN must be configured in .env');
    throw new AppError('Mintpay payment gateway is not properly configured on server.', 500);
  }
  if (!orderId) {
    throw new BadRequestError('Missing orderId');
  }

  const order = await Order.findById(orderId);
  const effectiveAmount = assertOrderPayable(order, {
    expectedMethod: 'mintpay',
    wrongMethodMessage: 'Order is not a Mintpay order',
    notPayableMessage: 'Order is not payable',
    invalidAmountMessage: 'Invalid order amount for Mintpay'
  });

  const customer = customerDetails || {};
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const clientIp = extractClientIp(req);

  const rawPhone = customer.contact || order.phone || '0770000000';
  let cleanPhone = String(rawPhone).replace(/[^0-9]/g, '');
  if (cleanPhone.startsWith('94') && cleanPhone.length > 9) {
    cleanPhone = `0${cleanPhone.slice(2)}`;
  } else if (!cleanPhone.startsWith('0') && cleanPhone.length === 9) {
    cleanPhone = `0${cleanPhone}`;
  }
  if (!cleanPhone || cleanPhone.length < 9) {
    cleanPhone = '0770000000';
  }

  const rawEmail = asCleanString(customer.email || order.userEmail, 'customer@vengase.com');
  const customerEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : 'customer@vengase.com';

  const nowFormatted = formatMintpayDate(new Date());
  const orderCreatedDate = order.createdAt ? formatMintpayDate(order.createdAt) : nowFormatted;

  const orderItems = Array.isArray(order.items) && order.items.length > 0 ? order.items : [];
  const formattedProducts = orderItems.map((item, idx) => {
    const rawPrice = Number(item.price);
    const itemPrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 1;
    const itemQuantity = Math.max(1, parseInt(item.quantity, 10) || 1);
    return {
      name: asCleanString(item.name, `Product ${idx + 1}`),
      product_id: asCleanString(item.productId || item.id || item._id, `PROD-${idx + 1}`),
      sku: asCleanString(item.size || item.sku, 'standard'),
      quantity: itemQuantity,
      unit_price: itemPrice.toFixed(4),
      created_date: nowFormatted,
      updated_date: nowFormatted
    };
  });

  if (formattedProducts.length === 0) {
    formattedProducts.push({
      name: `Order #${orderId}`,
      product_id: String(orderId),
      sku: 'standard',
      quantity: 1,
      unit_price: effectiveAmount.toFixed(4),
      created_date: nowFormatted,
      updated_date: nowFormatted
    });
  }

  const mintpayPayload = {
    merchant_id: config.merchantId,
    order_id: String(orderId),
    total_price: effectiveAmount.toFixed(4),
    channel: 'ONL',
    checkout_option: 'WEB',
    customer_email: customerEmail,
    customer_telephone: cleanPhone,
    ip: clientIp,
    x_forwarded_for: clientIp,
    delivery_street: asCleanString(customer.address || order.shippingAddress?.address, 'Street Address'),
    delivery_region: asCleanString(customer.city || order.shippingAddress?.city, 'Colombo'),
    delivery_postcode: asCleanString(customer.postalCode || order.shippingAddress?.postalCode, '00000'),
    cart_created_date: orderCreatedDate,
    cart_updated_date: nowFormatted,
    success_url: `${frontendUrl}/?payment=mintpay-callback&status=success&order_id=${encodeURIComponent(orderId)}`,
    fail_url: `${frontendUrl}/?payment=mintpay-callback&status=failed&order_id=${encodeURIComponent(orderId)}`,
    products: formattedProducts
  };

  logger.info(`[Mintpay] Sending order submission for order ${orderId}, total: ${mintpayPayload.total_price}, target: ${config.baseUrl}`);

  const response = await axios.post(`${config.baseUrl}/api/v2/purchase/merchant-gateway/`, mintpayPayload, {
    timeout: 20000,
    headers: {
      Authorization: `Token ${config.apiToken}`,
      'Content-Type': 'application/json'
    }
  });

  const responseData = response?.data;
  const purchaseId = responseData?.data?.id || responseData?.data?.uid;
  const checkoutLink = responseData?.data?.checkout_link;

  if (!checkoutLink || !purchaseId) {
    logger.error('[Mintpay] Order Submission response missing checkout_link:', responseData);
    throw new Error(responseData?.message || 'Invalid response from Mintpay API');
  }

  logger.info(`[Mintpay] Order submission success for ${orderId}, purchaseId: ${purchaseId}, checkout: ${checkoutLink}`);

  const mintpayPurchaseIds = appendAttemptId(
    order.paymentMeta?.mintpay_purchase_ids,
    order.paymentMeta?.mintpay_purchase_id,
    purchaseId
  );

  await persistPaymentMetaOrThrow(
    orderId,
    {
      ...(order.paymentMeta || {}),
      mintpay_purchase_id: purchaseId,
      mintpay_purchase_ids: mintpayPurchaseIds,
      merchant_id: config.merchantId,
      submitted_at: new Date()
    },
    {},
    'Failed to prepare Mintpay payment session. Please try again.'
  );

  return {
    url: checkoutLink,
    purchase_id: purchaseId,
    order_id: orderId
  };
};

/**
 * Checks one order against Mintpay's status API across all server-stored purchase attempts
 * (checking a caller-provided known purchaseId first, then the latest attempt, then earlier ones)
 * and settles it. Used on both browser return AND from the background reconciler.
 */
const reconcileMintpayOrder = async (order, preferredPurchaseId = '') => {
  const effectiveOrderId = order.orderId;
  if (['paid', 'completed'].includes(order.paymentStatus)) {
    const emails = await sendOrderConfirmationEmails(effectiveOrderId);
    return { payment_status: 'paid', ...(emails?.success === false ? { emails_pending: true } : {}) };
  }
  if (order.paymentStatus === 'refunded') return { payment_status: 'refunded' };

  const config = getMintpayConfig();
  if (!config.merchantId || !config.apiToken) {
    throw new Error('Mintpay is not configured (MINTPAY_MERCHANT_ID / MINTPAY_API_TOKEN)');
  }
  const candidatePurchaseIds = getStoredMintpayPurchaseIds(order, preferredPurchaseId);
  if (candidatePurchaseIds.length === 0) return { payment_status: 'pending', reason: 'no_purchase_recorded' };

  for (const purchaseId of candidatePurchaseIds) {
    const statusResponse = await axios.get(`${config.baseUrl}/api/v2/purchase/merchant-gateway/status-purchase/`, {
      params: { merchant_id: config.merchantId, purchase_id: purchaseId },
      headers: { Authorization: `Token ${config.apiToken}`, 'Content-Type': 'application/json' },
      timeout: 20000,
      validateStatus: (code) => (code >= 200 && code < 300) || code === 404
    });

    const data = statusResponse?.data?.data || {};
    const status = typeof data.status === 'string' ? data.status.trim() : '';
    logger.info(`[Mintpay] Status for order ${effectiveOrderId} (purchase ${purchaseId}): ${status || 'none'} (http ${statusResponse?.status})`);

    if (status.toLowerCase() !== 'approved') continue;

    const paidAmount = Number(data.total_price);
    const expectedAmount = Number(order.totalAmount);
    if (!Number.isFinite(paidAmount) || !Number.isFinite(expectedAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
      const reason = `Mintpay approved ${Number.isFinite(paidAmount) ? paidAmount.toFixed(2) : 'unknown amount'} but order total is ${Number.isFinite(expectedAmount) ? expectedAmount.toFixed(2) : 'unknown'}`;
      logger.warn(`[Mintpay] Order ${effectiveOrderId} needs manual review: ${reason}`);
      await Order.flagPaymentReview(effectiveOrderId, reason);
      return { payment_status: 'pending', review_required: true };
    }

    return settlePaidOrder(effectiveOrderId, 'Mintpay');
  }

  return { payment_status: 'pending' };
};

const verifyMintpayReturn = async (payload) => {
  const normalizedOrderId = normalizeOrderId(payload.order_id || payload.orderId || payload.x_order_id);
  const clientPurchaseId = String(payload.purchase_id || payload.purchaseId || payload.id || '').trim();

  if (!normalizedOrderId) {
    throw new BadRequestError('Missing order_id for Mintpay verification');
  }

  const order = await Order.findById(normalizedOrderId);
  if (!order) {
    throw new NotFoundError('Order not found');
  }

  const knownPurchaseIds = getStoredMintpayPurchaseIds(order);

  if (knownPurchaseIds.length === 0) {
    throw new BadRequestError('No Mintpay purchase recorded for this order');
  }
  if (clientPurchaseId && !knownPurchaseIds.includes(clientPurchaseId)) {
    logger.warn(`[Mintpay] purchase_id mismatch for order ${normalizedOrderId}`);
    throw new BadRequestError('Purchase does not match this order');
  }

  return reconcileMintpayOrder({ ...order, orderId: order.orderId || normalizedOrderId }, clientPurchaseId);
};

module.exports = {
  getMintpayConfig,
  formatMintpayDate,
  extractMintpayErrorMessage,
  getStoredMintpayPurchaseId,
  generateMintpayCheckout,
  reconcileMintpayOrder,
  verifyMintpayReturn
};
