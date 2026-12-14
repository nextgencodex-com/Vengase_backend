const logger = require('../utils/logger');
const {
  generateWebxpayCheckout,
  handleWebxpayCallback
} = require('../services/payment/gateways/webxpayGateway');
const {
  generatePayzyCheckout,
  verifyPayzyCallback
} = require('../services/payment/gateways/payzyGateway');
const {
  extractMintpayErrorMessage,
  generateMintpayCheckout,
  reconcileMintpayOrder,
  verifyMintpayReturn
} = require('../services/payment/gateways/mintpayGateway');
const {
  generateOnepayCheckout,
  handleOnepayWebhook,
  verifyOnepayReturn
} = require('../services/payment/gateways/onepayGateway');

// --- WEBXPAY ---

exports.generatePaymentPayload = async (req, res) => {
  try {
    const result = await generateWebxpayCheckout({
      orderId: req.body?.orderId,
      customerDetails: req.body?.customerDetails
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    logger.error('Error generating payment payload:', error);
    return res.status(500).json({ success: false, error: 'Payment setup failed' });
  }
};

exports.paymentCallback = async (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  try {
    const body = (req.body && Object.keys(req.body).length > 0) ? req.body : (req.query || {});
    logger.info('WebXPay Callback received:', body);
    const redirectResult = await handleWebxpayCallback({ body, ip: req.ip });
    return res.redirect(`${frontendUrl}/?payment=${redirectResult}`);
  } catch (error) {
    logger.error('Error in payment callback:', error);
    return res.redirect(`${frontendUrl}/?payment=failed`);
  }
};

// --- PAYZY ---

exports.generatePayzyPayload = async (req, res) => {
  try {
    const result = await generatePayzyCheckout({
      orderId: req.body?.orderId,
      customerDetails: req.body?.customerDetails
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    const upstreamMessage =
      error?.response?.data?.message ||
      error?.response?.data?.error ||
      error?.response?.data?.detail ||
      error?.message ||
      'Payzy payment setup failed';

    logger.error('Error in generatePayzyPayload:', {
      message: error?.message,
      code: error?.code,
      status: error?.response?.status,
      data: error?.response?.data
    });
    return res.status(500).json({ success: false, error: upstreamMessage });
  }
};

exports.verifyPayzyPayment = async (req, res) => {
  try {
    const payload = { ...req.query, ...req.body };
    const result = await verifyPayzyCallback(payload);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    logger.error('Error in verifyPayzyPayment:', error);
    return res.status(500).json({ success: false, error: 'Payment verification failed' });
  }
};

// --- MINTPAY ---

exports.generateMintpayPayload = async (req, res) => {
  try {
    const result = await generateMintpayCheckout({
      orderId: req.body?.orderId,
      customerDetails: req.body?.customerDetails,
      req
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    const upstreamError = extractMintpayErrorMessage(error?.response?.data);
    const upstreamMessage = upstreamError || error?.message || 'Mintpay payment setup failed';

    logger.error('[Mintpay] Error in generateMintpayPayload:', {
      message: error?.message,
      code: error?.code,
      status: error?.response?.status,
      data: error?.response?.data,
      parsedError: upstreamMessage
    });
    return res.status(500).json({ success: false, error: upstreamMessage });
  }
};

exports.reconcileMintpayOrder = reconcileMintpayOrder;

exports.verifyMintpayPayment = async (req, res) => {
  try {
    const payload = { ...req.query, ...req.body };
    const result = await verifyMintpayReturn(payload);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    logger.error('[Mintpay] Error in verifyMintpayPayment:', {
      message: error?.message,
      status: error?.response?.status,
      data: error?.response?.data
    });
    return res.status(500).json({ success: false, error: 'Mintpay payment verification failed' });
  }
};

// --- ONEPAY ---

exports.generateOnepayPayload = async (req, res) => {
  try {
    const result = await generateOnepayCheckout({
      orderId: req.body?.orderId,
      customerDetails: req.body?.customerDetails
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    const gatewayData = error?.response?.data;
    const validationErrors = gatewayData?.errors || gatewayData?.data?.errors ||
      (typeof gatewayData?.error === 'object' ? gatewayData.error : null);
    logger.error(`[OnePay] Error generating payment payload: ${JSON.stringify({
      message: error?.message,
      httpStatus: error?.response?.status,
      gatewayStatus: gatewayData?.status,
      gatewayMessage: gatewayData?.message,
      gatewayError: typeof gatewayData?.error === 'string' ? gatewayData.error : undefined,
      invalidFields: validationErrors && typeof validationErrors === 'object'
        ? Object.keys(validationErrors) : []
    })}`);
    return res.status(error?.response ? 502 : 500).json({
      success: false,
      error: error?.response?.data?.message || error?.message || 'Failed to initiate OnePay payment',
      ...(error?.response ? { code: 'ONEPAY_CHECKOUT_REJECTED' } : {})
    });
  }
};

exports.onepayCallback = async (req, res) => {
  try {
    const body = { ...req.query, ...req.body };
    const result = await handleOnepayWebhook(body);
    if (result.emails_pending) return res.status(503).json(result);
    return res.status(200).json(result);
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    logger.error('[OnePay] Callback verification failed:', error.message);
    return res.status(503).json({ success: false, error: 'Payment verification temporarily unavailable' });
  }
};

exports.verifyOnepayPayment = async (req, res) => {
  try {
    const payload = { ...req.query, ...req.body };
    const result = await verifyOnepayReturn(payload);
    return res.status(200).json(result);
  } catch (error) {
    if (error?.isOperational && error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    logger.error('[OnePay] Payment verification failed:', error.message);
    return res.status(503).json({ success: false, error: 'OnePay payment verification temporarily unavailable' });
  }
};
