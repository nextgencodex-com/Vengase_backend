const crypto = require('crypto');
const axios = require('axios');
const { getFirestore } = require('../../../../config/firebase');
const Order = require('../../../models/Order');
const logger = require('../../../utils/logger');
const { sendOrderConfirmationEmails } = require('../../../utils/emailService');
const {
  AppError,
  BadRequestError,
  NotFoundError,
  UnprocessableEntityError
} = require('../../../utils/AppError');
const {
  normalizeOrderId,
  asCleanString,
  appendAttemptId,
  assertOrderPayable,
  persistPaymentMetaOrThrow
} = require('../PaymentOrchestrator');

const getOnepayConfig = () => {
  const appId = String(process.env.ONEPAY_APP_ID || '').trim();
  const hashSalt = String(process.env.ONEPAY_HASH_SALT || '').trim();
  const appToken = String(process.env.ONEPAY_APP_TOKEN || '').trim();
  const callbackToken = String(process.env.ONEPAY_CALLBACK_TOKEN || '').trim();
  const baseUrl = String(process.env.ONEPAY_API_BASE_URL || 'https://api.onepay.lk').replace(/\/+$/, '');

  if (!appId || !hashSalt || !appToken) {
    throw new Error('OnePay is not properly configured on this server');
  }

  return { appId, hashSalt, appToken, callbackToken, baseUrl };
};

const generateOnepayCheckout = async ({ orderId: rawOrderId, customerDetails }) => {
  const orderId = normalizeOrderId(rawOrderId);
  if (!orderId) {
    throw new BadRequestError('Order ID and amount are required');
  }

  const order = await Order.findById(orderId);
  const amount = assertOrderPayable(order, {
    expectedMethod: 'onepay',
    requireMethodMatch: true,
    notFoundMessage: 'OnePay order not found',
    notPayableMessage: 'Order is not payable',
    invalidAmountMessage: 'Invalid order amount'
  });

  const config = getOnepayConfig();
  const formattedAmount = amount.toFixed(2);
  const frontendUrlStr = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const currency = 'LKR';

  const hash = crypto.createHash('sha256')
    .update(`${config.appId}${currency}${formattedAmount}${config.hashSalt}`)
    .digest('hex');

  const firstName = asCleanString(customerDetails?.firstName || customerDetails?.name, 'Customer');
  const lastName = asCleanString(customerDetails?.lastName, '');
  const customerEmail = asCleanString(order.userEmail);
  const rawPhone = String(order.phone || customerDetails?.contact || customerDetails?.phone || '')
    .replace(/[^+\d]/g, '')
    .replace(/^\+940/, '+94');
  const cleanPhone = rawPhone.startsWith('+')
    ? rawPhone
    : rawPhone.startsWith('00')
      ? `+${rawPhone.slice(2)}`
      : rawPhone.startsWith('94')
        ? `+${rawPhone}`
        : `+94${rawPhone.replace(/^0/, '')}`;

  if (!/^\+[1-9]\d{7,14}$/.test(cleanPhone)) {
    throw new UnprocessableEntityError('Please enter a valid phone number including the country code.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    throw new UnprocessableEntityError('Please enter a valid email address.');
  }

  let parsedFrontendUrl;
  try {
    parsedFrontendUrl = new URL(frontendUrlStr);
  } catch (_) {
    /* validated below */
  }
  if (parsedFrontendUrl?.protocol !== 'https:') {
    throw new AppError('OnePay requires an HTTPS storefront return URL. Please contact the store.', 500);
  }

  const redirectUrl = `${frontendUrlStr}/checkout?payment=onepay-callback&order_id=${encodeURIComponent(orderId)}`;
  const onepayPayload = {
    app_id: config.appId,
    amount: formattedAmount,
    currency,
    hash,
    reference: String(orderId),
    customer_first_name: firstName,
    customer_last_name: lastName || firstName,
    customer_phone_number: cleanPhone,
    customer_email: customerEmail,
    transaction_redirect_url: redirectUrl,
    additionalData: JSON.stringify({ order_id: orderId })
  };

  logger.info(`[OnePay] Requesting checkout link for order ${orderId}, amount: ${formattedAmount}`);

  const response = await axios.post(`${config.baseUrl}/v3/checkout/link/`, onepayPayload, {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: config.appToken
    },
    timeout: 20000
  });

  const responseData = response?.data;
  logger.info(`[OnePay] Checkout response for order ${orderId}: ${JSON.stringify({
    status: responseData?.status,
    message: responseData?.message
  })}`);

  const checkoutUrl = responseData?.data?.gateway?.redirect_url ||
    responseData?.data?.gateway_url ||
    responseData?.data?.redirect_url ||
    responseData?.data?.payment_url ||
    responseData?.redirect_url ||
    responseData?.gateway_url ||
    responseData?.url;
  const transactionId = responseData?.data?.ipg_transaction_id ||
    responseData?.data?.transaction_id ||
    responseData?.ipg_transaction_id ||
    responseData?.transaction_id;

  if (!checkoutUrl || !transactionId) {
    logger.error('[OnePay] Response missing checkout URL:', responseData);
    const gatewayError = new Error(responseData?.message || responseData?.error || 'Invalid response from OnePay API');
    gatewayError.response = { status: response.status, data: responseData };
    throw gatewayError;
  }

  const onepayTransactionIds = appendAttemptId(
    order.paymentMeta?.onepay_transaction_ids,
    order.paymentMeta?.onepay_transaction_id,
    transactionId
  );

  await persistPaymentMetaOrThrow(
    orderId,
    {
      ...(order.paymentMeta || {}),
      onepay_transaction_id: transactionId,
      onepay_transaction_ids: onepayTransactionIds,
      onepay_initiated_at: new Date()
    },
    { paymentMethod: 'onepay' },
    `Could not save OnePay transaction for order ${orderId}`
  );

  return {
    url: checkoutUrl,
    transaction_id: transactionId,
    order_id: orderId
  };
};

const verifyStoredOnepayPayment = async (order, incomingTransactionId) => {
  if (order.paymentStatus === 'refunded') {
    return { success: false, payment_status: 'refunded' };
  }

  const latestTxId = order.paymentMeta?.onepay_transaction_id;
  const knownTxIds = Array.isArray(order.paymentMeta?.onepay_transaction_ids)
    ? order.paymentMeta.onepay_transaction_ids
    : (latestTxId ? [latestTxId] : []);

  let candidateTxIds = [];
  if (incomingTransactionId) {
    if (!knownTxIds.includes(incomingTransactionId)) {
      return { success: false, payment_status: order.paymentStatus || 'pending' };
    }
    candidateTxIds = [incomingTransactionId];
  } else {
    candidateTxIds = Array.from(new Set([latestTxId, ...knownTxIds].filter(Boolean)));
  }
  if (candidateTxIds.length === 0) {
    return { success: false, payment_status: order.paymentStatus || 'pending' };
  }

  if (!['paid', 'completed'].includes(order.paymentStatus)) {
    const config = getOnepayConfig();
    let matchedTransactionId = null;

    for (const transactionId of candidateTxIds) {
      const response = await axios.post(`${config.baseUrl}/v3/transaction/status/`, {
        app_id: config.appId,
        onepay_transaction_id: transactionId
      }, {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: config.appToken
        },
        timeout: 20000
      });

      const data = response?.data?.data || response?.data;
      const paid = data?.status === true &&
        data.ipg_transaction_id === transactionId &&
        data.currency === 'LKR' &&
        Number.isFinite(Number(data.amount)) &&
        Math.round(Number(data.amount) * 100) === Math.round(Number(order.totalAmount) * 100);

      if (paid) {
        matchedTransactionId = transactionId;
        break;
      }
    }

    if (!matchedTransactionId) {
      return { success: false, payment_status: order.paymentStatus || 'pending' };
    }
    await Order.confirmOnepayPayment(order.orderId, matchedTransactionId);
  }

  const emails = await sendOrderConfirmationEmails(order.orderId);
  return {
    success: true,
    payment_status: 'paid',
    ...(emails?.success === false ? { emails_pending: true } : {})
  };
};

const handleOnepayWebhook = async (body) => {
  const transactionId = String(body.transaction_id || body.ipg_transaction_id || body.data?.transaction_id || '').trim();
  if (!transactionId) {
    throw new BadRequestError('Transaction ID required');
  }

  let order = null;
  if (typeof Order.findByOnepayTransactionId === 'function') {
    order = await Order.findByOnepayTransactionId(transactionId);
  } else {
    const ordersCol = getFirestore().collection('orders');
    let snap = await ordersCol
      .where('paymentMeta.onepay_transaction_ids', 'array-contains', transactionId)
      .limit(1)
      .get();
    if (snap.empty) {
      snap = await ordersCol
        .where('paymentMeta.onepay_transaction_id', '==', transactionId)
        .limit(1)
        .get();
    }
    order = snap.empty ? null : snap.docs[0].data();
  }
  if (!order) {
    throw new NotFoundError('OnePay order not found');
  }
  if (order.paymentMethod !== 'onepay') {
    throw new BadRequestError('Invalid payment method');
  }

  return verifyStoredOnepayPayment(order, transactionId);
};

const verifyOnepayReturn = async (payload) => {
  const orderId = normalizeOrderId(payload.order_id || payload.orderId || payload.reference);
  if (!orderId) {
    throw new BadRequestError('Order ID required');
  }

  const order = await Order.findById(orderId);
  if (!order || order.paymentMethod !== 'onepay') {
    throw new NotFoundError('OnePay order not found');
  }

  const transactionId = String(payload.transaction_id || payload.ipg_transaction_id || payload.id || '').trim();
  return verifyStoredOnepayPayment(order, transactionId);
};

module.exports = {
  getOnepayConfig,
  generateOnepayCheckout,
  verifyStoredOnepayPayment,
  handleOnepayWebhook,
  verifyOnepayReturn
};
