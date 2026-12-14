const crypto = require('crypto');
const axios = require('axios');
const Order = require('../../../models/Order');
const logger = require('../../../utils/logger');
const { AppError, BadRequestError, NotFoundError } = require('../../../utils/AppError');
const {
  safeEqual,
  normalizeOrderId,
  asCleanString,
  assertOrderPayable,
  persistPaymentMetaOrThrow,
  settlePaidOrder,
  failOrderPayment
} = require('../PaymentOrchestrator');

const PAYZY_SIGNED_FIELDS_REQUEST = 'x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version,signed_field_names';
const PAYZY_SIGNED_FIELDS_RESPONSE = `response_code,${PAYZY_SIGNED_FIELDS_REQUEST}`;

const getPayzyConfig = () => ({
  secretKey: String(process.env.PAYZY_SECRET_KEY || '').trim(),
  shopId: String(process.env.PAYZY_SHOP_ID || '').trim(),
  testMode: String(process.env.PAYZY_TEST_MODE || 'off').trim(),
  apiBaseUrl: String(process.env.PAYZY_API_BASE_URL || 'https://api.payzy.lk').replace(/\/+$/, '')
});

if (!process.env.PAYZY_SECRET_KEY) {
  logger.warn('PAYZY_SECRET_KEY is not set in environment variables!');
}

const getByPath = (obj, path) => path.reduce((acc, key) => (acc && acc[key] !== undefined ? acc[key] : undefined), obj);

const resolvePayzyCheckoutUrl = (responseData) => {
  const knownPaths = [
    ['url'],
    ['checkout_url'],
    ['redirect_url'],
    ['payment_url'],
    ['data', 'url'],
    ['data', 'checkout_url'],
    ['data', 'redirect_url'],
    ['data', 'payment_url'],
    ['data', 'payment', 'url'],
    ['result', 'url'],
    ['result', 'checkout_url'],
    ['result', 'redirect_url'],
    ['result', 'payment_url']
  ];

  for (const path of knownPaths) {
    const value = getByPath(responseData, path);
    if (typeof value === 'string' && value.startsWith('http')) {
      return value;
    }
  }
  return '';
};

const serializePayzyMeta = (meta, { responseCode = null, versionEquals = false } = {}) => {
  const prefix = responseCode !== null ? `response_code=${String(responseCode ?? '').trim()},` : '';
  const signedFields = responseCode !== null ? PAYZY_SIGNED_FIELDS_RESPONSE : PAYZY_SIGNED_FIELDS_REQUEST;
  const fields = [
    `x_test_mode=${meta.x_test_mode}`,
    `x_shopid=${meta.x_shopid}`,
    `x_amount=${meta.x_amount}`,
    `x_order_id=${meta.x_order_id}`,
    `x_response_url=${meta.x_response_url}`,
    `x_first_name=${meta.x_first_name}`,
    `x_last_name=${meta.x_last_name}`,
    `x_company=${meta.x_company}`,
    `x_address=${meta.x_address}`,
    `x_country=${meta.x_country}`,
    `x_state=${meta.x_state}`,
    `x_city=${meta.x_city}`,
    `x_zip=${meta.x_zip}`,
    `x_phone=${meta.x_phone}`,
    `x_email=${meta.x_email}`,
    `x_ship_to_first_name=${meta.x_ship_to_first_name}`,
    `x_ship_to_last_name=${meta.x_ship_to_last_name}`,
    `x_ship_to_company=${meta.x_ship_to_company}`,
    `x_ship_to_address=${meta.x_ship_to_address}`,
    `x_ship_to_country=${meta.x_ship_to_country}`,
    `x_ship_to_state=${meta.x_ship_to_state}`,
    `x_ship_to_city=${meta.x_ship_to_city}`,
    `x_ship_to_zip=${meta.x_ship_to_zip}`,
    `x_freight=${meta.x_freight}`,
    `x_platform=${meta.x_platform}`,
    `${versionEquals ? 'x_version=' : 'x_version'}${meta.x_version}`,
    `signed_field_names=${signedFields}`
  ];
  return `${prefix}${fields.join(',')}`;
};

const generatePayzyCheckout = async ({ orderId, customerDetails }) => {
  const config = getPayzyConfig();
  if (!config.secretKey || !config.shopId) {
    logger.error('Payzy configuration missing in environment variables!');
    throw new AppError('Payzy payment gateway is not properly configured.', 500);
  }
  if (!orderId) {
    throw new BadRequestError('Missing orderId');
  }

  const order = await Order.findById(orderId);
  const effectiveAmount = assertOrderPayable(order, {
    expectedMethod: 'payzy',
    wrongMethodMessage: 'Order is not a Payzy order',
    notPayableMessage: 'Order is not payable',
    invalidAmountMessage: 'Invalid order amount for Payzy'
  });

  const customer = customerDetails || {};
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const x_amount = effectiveAmount.toFixed(2);
  const x_first_name = asCleanString(customer.firstName, 'Customer');
  const x_last_name = asCleanString(customer.lastName, 'Name');
  const x_company = 'Vengase';
  const x_address = asCleanString(customer.address, 'Address');
  const x_country = asCleanString(customer.country, 'Sri Lanka');
  const x_state = asCleanString(customer.state, 'Western');
  const x_city = asCleanString(customer.city, 'City');
  const x_zip = asCleanString(customer.postalCode, '00000');
  const x_phone = asCleanString(customer.contact, '000000000');
  const x_email = asCleanString(customer.email, 'customer@example.com');

  const paymentMeta = {
    x_test_mode: asCleanString(config.testMode, 'on'),
    x_shopid: config.shopId,
    x_amount,
    x_order_id: asCleanString(orderId, ''),
    x_response_url: `${frontendUrl}/?payment=payzy-callback`,
    x_first_name,
    x_last_name,
    x_company,
    x_address,
    x_country,
    x_state,
    x_city,
    x_zip,
    x_phone,
    x_email,
    x_ship_to_first_name: x_first_name,
    x_ship_to_last_name: x_last_name,
    x_ship_to_company: x_company,
    x_ship_to_address: x_address,
    x_ship_to_country: x_country,
    x_ship_to_state: x_state,
    x_ship_to_city: x_city,
    x_ship_to_zip: x_zip,
    x_freight: '0.00',
    x_platform: 'custom',
    x_version: '1.0'
  };

  logger.info(`Payzy payload amount resolved for order ${orderId}: ${x_amount}`);

  const list = serializePayzyMeta(paymentMeta, { versionEquals: false });
  const hash = crypto.createHmac('sha256', config.secretKey).update(list).digest('base64');

  await persistPaymentMetaOrThrow(
    orderId,
    paymentMeta,
    {},
    'Failed to prepare Payzy payment session. Please try again.'
  );

  const payload = {
    ...paymentMeta,
    signed_field_names: PAYZY_SIGNED_FIELDS_REQUEST,
    signature: hash
  };

  const response = await axios.post(`${config.apiBaseUrl}/checkout/custom-checkout`, payload, {
    timeout: 20000,
    headers: { 'Content-Type': 'application/json' }
  });

  const payzyUrl = resolvePayzyCheckoutUrl(response?.data || {});
  if (!payzyUrl) {
    logger.error('Unexpected Payzy response shape (could not resolve checkout URL):', response.data);
    throw new Error('Invalid response from Payzy API');
  }

  logger.info(`Payzy checkout URL resolved for order ${orderId}: ${payzyUrl}`);
  return {
    url: payzyUrl,
    data: {
      x_order_id: paymentMeta.x_order_id,
      x_amount,
      x_test_mode: paymentMeta.x_test_mode,
      responseShape: Object.keys(response?.data || {})
    }
  };
};

const verifyPayzyCallback = async (payload) => {
  const config = getPayzyConfig();
  const rawOrderId = payload.x_order_id || payload.order_id || payload.orderId;
  const responseCode = payload.response_code || payload.responseCode || payload.code;
  const signature = payload.signature || payload.sig || payload.hash;
  const normalizedOrderId = normalizeOrderId(rawOrderId);

  if (!normalizedOrderId || !signature) {
    throw new BadRequestError('Missing parameters');
  }

  const order = await Order.findById(normalizedOrderId);
  if (!order) {
    throw new NotFoundError('Order not found');
  }

  const meta = order.paymentMeta;
  if (!meta) {
    throw new BadRequestError('Payment metadata not found for this order');
  }
  if (!config.secretKey) {
    logger.error('Payzy verification rejected: PAYZY_SECRET_KEY is not configured');
    throw new AppError('Payzy verification is not configured', 500);
  }

  const normalizedMeta = Object.fromEntries(
    Object.entries(meta).map(([k, v]) => [k, String(v ?? '').trim()])
  );
  const hash1 = crypto.createHmac('sha256', config.secretKey)
    .update(serializePayzyMeta(normalizedMeta, { responseCode, versionEquals: false }))
    .digest('base64')
    .replace(/\s/g, '+');
  const hash2 = crypto.createHmac('sha256', config.secretKey)
    .update(serializePayzyMeta(normalizedMeta, { responseCode, versionEquals: true }))
    .digest('base64')
    .replace(/\s/g, '+');

  const formattedReceivedSignature = String(signature).replace(/\s/g, '+');
  const effectiveOrderId = order.orderId || normalizedOrderId;

  if (!safeEqual(hash1, formattedReceivedSignature) && !safeEqual(hash2, formattedReceivedSignature)) {
    logger.warn(`Payzy signature mismatch for order ${effectiveOrderId}`);
    throw new BadRequestError('Signature mismatch');
  }

  const rawCode = String(responseCode ?? '').trim().toLowerCase();
  const isSuccess = rawCode === '00' || rawCode === '0' || rawCode === 'success' || rawCode === 'approved';

  if (isSuccess) {
    await settlePaidOrder(effectiveOrderId, 'Payzy');
    return { payment_status: 'paid' };
  }

  await failOrderPayment(effectiveOrderId, 'Payzy', `code ${responseCode}`);
  return { payment_status: 'failed' };
};

module.exports = {
  getPayzyConfig,
  resolvePayzyCheckoutUrl,
  generatePayzyCheckout,
  verifyPayzyCallback
};
