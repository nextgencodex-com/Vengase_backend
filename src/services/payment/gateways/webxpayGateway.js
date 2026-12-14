const crypto = require('crypto');
const Order = require('../../../models/Order');
const logger = require('../../../utils/logger');
const { auditLog } = require('../../../utils/auditLogger');
const { BadRequestError, AppError } = require('../../../utils/AppError');
const {
  safeEqual,
  normalizeOrderId,
  assertOrderPayable,
  settlePaidOrder,
  failOrderPayment
} = require('../PaymentOrchestrator');

const normalizePemKey = (rawKey) => {
  if (!rawKey) return null;
  const keyWithNewlines = String(rawKey)
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim();

  return keyWithNewlines
    .split('\n')
    .map((line) => line.trim())
    .join('\n');
};

const getWebxpayPadding = () => {
  const mode = String(process.env.WEBXPAY_ENCRYPTION_PADDING || 'pkcs1').toLowerCase();
  return mode === 'oaep'
    ? crypto.constants.RSA_PKCS1_OAEP_PADDING
    : crypto.constants.RSA_PKCS1_PADDING;
};

const getWebxpayConfig = () => ({
  secretKey: String(process.env.WEBXPAY_SECRET_KEY || '').trim(),
  publicKey: normalizePemKey(process.env.WEBXPAY_PUBLIC_KEY),
  checkoutUrl: process.env.WEBXPAY_CHECKOUT_URL || 'https://webxpay.com/index.php?route=checkout/billing',
  padding: getWebxpayPadding()
});

// Startup key diagnostics (preserves existing boot log telemetry)
const bootConfig = getWebxpayConfig();
if (!bootConfig.secretKey) {
  logger.error('WEBXPAY_SECRET_KEY is not set in environment variables!');
}
if (!bootConfig.publicKey) {
  logger.warn('WEBXPAY_PUBLIC_KEY is not set — callback RSA decryption will be skipped.');
} else {
  try {
    const keyObj = crypto.createPublicKey(bootConfig.publicKey);
    const normalizedPem = keyObj.export({ type: 'spki', format: 'pem' }).toString();
    const fingerprint = crypto.createHash('sha256').update(normalizedPem).digest('hex').slice(0, 16);
    const paddingName = bootConfig.padding === crypto.constants.RSA_PKCS1_OAEP_PADDING ? 'OAEP' : 'PKCS1';
    logger.info(`[WebXPay] Public key loaded (fingerprint: ${fingerprint}, padding: ${paddingName})`);
  } catch (e) {
    logger.error(`[WebXPay] Invalid public key format: ${e.message}`);
  }
}

const generateWebxpayCheckout = async ({ orderId, customerDetails }) => {
  const clean = (value, fallback = '') => String(value ?? fallback).trim();
  const cleanPhone = (value) => clean(value).replace(/[^0-9]/g, '');
  const cleanPostal = (value) => clean(value).replace(/[^0-9A-Za-z]/g, '');
  const config = getWebxpayConfig();

  if (!config.secretKey || !config.publicKey) {
    logger.error('WebXPay config missing. secret/public key must be configured.');
    throw new AppError('WebXPay is not configured. Please contact support.', 500);
  }

  const normalizedOrderId = String(orderId || '').trim();
  if (!normalizedOrderId) {
    throw new BadRequestError('Invalid orderId for payment.');
  }

  const order = await Order.findById(normalizedOrderId);
  const normalizedAmount = assertOrderPayable(order, {
    notFoundMessage: 'Order not found.',
    notPayableMessage: 'Order is not payable.',
    invalidAmountMessage: 'Invalid amount for payment.'
  });

  const amountForGateway = normalizedAmount.toFixed(2);
  const paymentString = `${normalizedOrderId}|${amountForGateway}`;
  const encrypted = crypto.publicEncrypt(
    { key: config.publicKey, padding: config.padding },
    Buffer.from(paymentString, 'utf8')
  );

  const payload = {
    first_name: clean(customerDetails?.firstName, 'Customer'),
    last_name: clean(customerDetails?.lastName, 'Name'),
    email: clean(customerDetails?.email, 'customer@example.com'),
    contact_number: cleanPhone(customerDetails?.contact) || '000000000',
    address_line_one: clean(customerDetails?.address, 'Address'),
    city: clean(customerDetails?.city, 'City'),
    state: clean(customerDetails?.state, 'State'),
    postal_code: cleanPostal(customerDetails?.postalCode) || '00000',
    country: clean(customerDetails?.country, 'Sri Lanka'),
    process_currency: 'LKR',
    cms: 'PHP',
    payment: encrypted.toString('base64'),
    secret_key: config.secretKey,
    custom_fields: Buffer.from('').toString('base64')
  };

  logger.info(`[WebXPay] Payload generated for order ${normalizedOrderId}, amount ${amountForGateway}, url: ${config.checkoutUrl}`);

  return { payload, url: config.checkoutUrl };
};

const handleWebxpayCallback = async ({ body, ip }) => {
  const config = getWebxpayConfig();

  if (!config.secretKey || !config.publicKey) {
    logger.error('WebXPay callback rejected: gateway keys not configured on server');
    return 'failed';
  }

  const receivedSecretKey = String(body.secret_key || body.secretKey || body.x_secret_key || '').trim();
  if (!receivedSecretKey || !safeEqual(receivedSecretKey, config.secretKey)) {
    auditLog('WEBXPAY_CALLBACK_REJECTED', {
      ip,
      outcome: 'denied',
      details: { reason: 'missing_or_mismatched_secret_key' }
    });
    return 'failed';
  }

  const paymentB64 = body.payment || body.payment_data || body.paymentData || body.x_payment;
  if (!paymentB64 || typeof paymentB64 !== 'string') {
    auditLog('WEBXPAY_CALLBACK_REJECTED', {
      ip,
      outcome: 'denied',
      details: { reason: 'missing_encrypted_payment_blob' }
    });
    return 'failed';
  }

  let orderId = null;
  let statusCode = null;
  let comment = '';

  try {
    const decryptedData = crypto.publicDecrypt(
      { key: config.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(paymentB64, 'base64')
    ).toString('utf8');

    const parts = decryptedData.split('|');
    if (parts.length < 4) {
      throw new Error('Malformed decrypted WebXPay payload');
    }
    orderId = parts[0] || null;
    statusCode = parts[3] || null;
    comment = parts[4] || '';
  } catch (decryptErr) {
    auditLog('WEBXPAY_CALLBACK_REJECTED', {
      ip,
      outcome: 'denied',
      details: { reason: 'rsa_decryption_failed', error: decryptErr.message }
    });
    return 'failed';
  }

  orderId = normalizeOrderId(orderId);
  logger.info(`WebXPay parsed: orderId=${orderId}, statusCode=${statusCode}, comment=${comment}`);

  if (!orderId) {
    logger.warn('WebXPay callback: could not determine orderId — order status not updated');
    return 'failed';
  }

  const normalizedStatus = String(statusCode ?? '').trim().toLowerCase();
  const isSuccess = ['0', '00', '1', 'ok', 'success', 'approved', 'paid'].includes(normalizedStatus);

  if (isSuccess) {
    await settlePaidOrder(orderId, 'WebXPay');
    return 'success';
  }

  await failOrderPayment(orderId, 'WebXPay', `statusCode=${statusCode}`);
  return 'failed';
};

module.exports = {
  normalizePemKey,
  getWebxpayConfig,
  generateWebxpayCheckout,
  handleWebxpayCallback
};
