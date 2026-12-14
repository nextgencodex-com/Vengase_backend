const crypto = require('crypto');
const logger = require('../utils/logger');
const { auditLog } = require('../utils/auditLogger');
const Order = require('../models/Order');
const { sendOrderConfirmationEmails } = require('../utils/emailService');

const safeEqual = (a, b) => {
    const strA = String(a ?? '');
    const strB = String(b ?? '');
    if (!strA || !strB) return false;
    const bufA = Buffer.from(strA, 'utf8');
    const bufB = Buffer.from(strB, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

const normalizePemKey = (rawKey) => {
    if (!rawKey) return null;

    const keyWithNewlines = String(rawKey)
        .replace(/\\n/g, '\n')
        .replace(/\r/g, '')
        .trim();

    // Preserve header/footer, trim only inner lines to avoid accidental whitespace corruption.
    return keyWithNewlines
        .split('\n')
        .map((line) => line.trim())
        .join('\n');
};

const getWebxpayPadding = () => {
    const mode = String(process.env.WEBXPAY_ENCRYPTION_PADDING || 'pkcs1').toLowerCase();
    if (mode === 'oaep') {
        return crypto.constants.RSA_PKCS1_OAEP_PADDING;
    }
    return crypto.constants.RSA_PKCS1_PADDING;
};

const normalizeOrderId = (value) => {
    if (value === undefined || value === null) return '';
    try {
        return decodeURIComponent(String(value)).replace(/\0/g, '').trim();
    } catch (_) {
        return String(value).replace(/\0/g, '').trim();
    }
};

// All secrets MUST be set in .env — no hardcoded fallbacks
const WEBXPAY_SECRET_KEY = process.env.WEBXPAY_SECRET_KEY;
const WEBXPAY_PUBLIC_KEY = normalizePemKey(process.env.WEBXPAY_PUBLIC_KEY);
const WEBXPAY_CHECKOUT_URL = process.env.WEBXPAY_CHECKOUT_URL || 'https://webxpay.com/index.php?route=checkout/billing';
const WEBXPAY_ENCRYPTION_PADDING = getWebxpayPadding();

const PAYZY_SECRET_KEY = process.env.PAYZY_SECRET_KEY || '';
const PAYZY_SHOP_ID = process.env.PAYZY_SHOP_ID || '';
const PAYZY_TEST_MODE = process.env.PAYZY_TEST_MODE || 'off';
const PAYZY_API_BASE_URL = String(process.env.PAYZY_API_BASE_URL || 'https://api.payzy.lk').replace(/\/+$/, '');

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

if (!WEBXPAY_SECRET_KEY) {
  logger.error('WEBXPAY_SECRET_KEY is not set in environment variables!');
}
if (!WEBXPAY_PUBLIC_KEY) {
  logger.warn('WEBXPAY_PUBLIC_KEY is not set — callback RSA decryption will be skipped.');
}
if (WEBXPAY_PUBLIC_KEY) {
    try {
        const keyObj = crypto.createPublicKey(WEBXPAY_PUBLIC_KEY);
        const normalizedPem = keyObj.export({ type: 'spki', format: 'pem' }).toString();
        const fingerprint = crypto.createHash('sha256').update(normalizedPem).digest('hex').slice(0, 16);
        const paddingName = WEBXPAY_ENCRYPTION_PADDING === crypto.constants.RSA_PKCS1_OAEP_PADDING ? 'OAEP' : 'PKCS1';
        logger.info(`[WebXPay] Public key loaded (fingerprint: ${fingerprint}, padding: ${paddingName})`);
    } catch (e) {
        logger.error(`[WebXPay] Invalid public key format: ${e.message}`);
    }
}
if (!process.env.PAYZY_SECRET_KEY) {
  logger.warn('PAYZY_SECRET_KEY is not set in environment variables!');
}

exports.generatePaymentPayload = async (req, res, next) => {
    try {
        const { orderId, customerDetails } = req.body;

        const clean = (value, fallback = '') => String(value ?? fallback).trim();
        const cleanPhone = (value) => clean(value).replace(/[^0-9]/g, '');
        const cleanPostal = (value) => clean(value).replace(/[^0-9A-Za-z]/g, '');

        if (!WEBXPAY_SECRET_KEY || !WEBXPAY_PUBLIC_KEY) {
            logger.error('WebXPay config missing. secret/public key must be configured.');
            return res.status(500).json({
                success: false,
                error: 'WebXPay is not configured. Please contact support.'
            });
        }

        const normalizedOrderId = String(orderId || '').trim();

        if (!normalizedOrderId) {
            return res.status(400).json({ success: false, error: 'Invalid orderId for payment.' });
        }

        // Always fetch authoritative order amount from Firestore (never trust client-submitted amount)
        const order = await Order.findById(normalizedOrderId);
        if (!order) {
            return res.status(404).json({ success: false, error: 'Order not found.' });
        }
        if (['paid', 'completed', 'refunded'].includes(order.paymentStatus) || order.orderStatus === 'cancelled') {
            return res.status(409).json({ success: false, error: 'Order is not payable.' });
        }

        const normalizedAmount = Number(order.totalAmount);
        if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid amount for payment.' });
        }

        const amountForGateway = normalizedAmount.toFixed(2);

        // The format should be: unique_order_id|total_amount (Eg : 12001|2567.50)
        const paymentString = `${normalizedOrderId}|${amountForGateway}`;

        // Encrypt using RSA public key and encode in Base64
        const buffer = Buffer.from(paymentString, 'utf8');
        const encrypted = crypto.publicEncrypt({
            key: WEBXPAY_PUBLIC_KEY,
            padding: WEBXPAY_ENCRYPTION_PADDING
        }, buffer);
        const paymentData = encrypted.toString('base64');

        // Optional custom fields
        const customFields = Buffer.from('').toString('base64'); 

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
            process_currency: 'LKR', // Or USD depending on your stores
            cms: 'PHP',
            payment: paymentData,
            secret_key: String(WEBXPAY_SECRET_KEY).trim(),
            custom_fields: customFields
        };

        logger.info(`[WebXPay] Payload generated for order ${normalizedOrderId}, amount ${amountForGateway}, url: ${WEBXPAY_CHECKOUT_URL}`);

        res.status(200).json({
            success: true,
            payload: payload,
            url: WEBXPAY_CHECKOUT_URL
        });
    } catch (error) {
        logger.error('Error generating payment payload:', error);
        res.status(500).json({ success: false, error: 'Payment setup failed' });
    }
};

exports.paymentCallback = async (req, res, next) => {
    const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
    try {
        const body = (req.body && Object.keys(req.body).length > 0) ? req.body : (req.query || {});
        logger.info('WebXPay Callback received:', body);

        // ----- Fail-closed security guard: require configured keys and matching secret_key -----
        const expectedSecretKey = String(WEBXPAY_SECRET_KEY || '').trim();
        if (!expectedSecretKey || !WEBXPAY_PUBLIC_KEY) {
            logger.error('WebXPay callback rejected: gateway keys not configured on server');
            return res.redirect(`${FRONTEND_URL}/?payment=failed`);
        }

        const receivedSecretKey = String(
            body.secret_key || body.secretKey || body.x_secret_key || ''
        ).trim();

        if (!receivedSecretKey || !safeEqual(receivedSecretKey, expectedSecretKey)) {
            auditLog('WEBXPAY_CALLBACK_REJECTED', {
                ip: req.ip,
                outcome: 'denied',
                details: { reason: 'missing_or_mismatched_secret_key' }
            });
            return res.redirect(`${FRONTEND_URL}/?payment=failed`);
        }

        // ----- Parse RSA-signed payment blob (no unencrypted/plain-base64 fallbacks) -----
        const paymentB64 = body.payment || body.payment_data || body.paymentData || body.x_payment;
        if (!paymentB64 || typeof paymentB64 !== 'string') {
            auditLog('WEBXPAY_CALLBACK_REJECTED', {
                ip: req.ip,
                outcome: 'denied',
                details: { reason: 'missing_encrypted_payment_blob' }
            });
            return res.redirect(`${FRONTEND_URL}/?payment=failed`);
        }

        let orderId = null;
        let statusCode = null;
        let comment = '';

        try {
            const buffer = Buffer.from(paymentB64, 'base64');
            const decryptedData = crypto.publicDecrypt(
                { key: WEBXPAY_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
                buffer
            ).toString('utf8');

            const parts = decryptedData.split('|');
            if (parts.length < 4) {
                throw new Error('Malformed decrypted WebXPay payload');
            }
            orderId    = parts[0] || null;
            statusCode = parts[3] || null;
            comment    = parts[4] || '';
        } catch (decryptErr) {
            auditLog('WEBXPAY_CALLBACK_REJECTED', {
                ip: req.ip,
                outcome: 'denied',
                details: { reason: 'rsa_decryption_failed', error: decryptErr.message }
            });
            return res.redirect(`${FRONTEND_URL}/?payment=failed`);
        }

        orderId = normalizeOrderId(orderId);
        logger.info(`WebXPay parsed: orderId=${orderId}, statusCode=${statusCode}, comment=${comment}`);

        let redirectResult = 'failed';
        if (orderId) {
            const normalizedStatus = String(statusCode ?? '').trim().toLowerCase();
            // Free-text comments can say "not approved" or "unsuccessful".
            // Only the result code determines whether confirmation emails are due.
            const isSuccess = ['0', '00', '1', 'ok', 'success', 'approved', 'paid'].includes(normalizedStatus);

            if (isSuccess) {
                await Order.markPaymentPaid(orderId);
                logger.info(`Order ${orderId} payment marked as PAID and CONFIRMED`);
                redirectResult = 'success';
                
                // Send confirmation email
                try {
                    await sendOrderConfirmationEmails(orderId);
                } catch (err) {
                    logger.error(err);
                }
            } else {
                await Order.markPaymentFailed(orderId);
                logger.info(`Order ${orderId} payment marked as FAILED (statusCode=${statusCode})`);
                redirectResult = 'failed';
            }
        } else {
            logger.warn('WebXPay callback: could not determine orderId — order status not updated');
        }

        res.redirect(`${FRONTEND_URL}/?payment=${redirectResult}`);
    } catch (error) {
        logger.error('Error in payment callback:', error);
        const FRONTEND_URL_SAFE = process.env.FRONTEND_URL || 'http://localhost:5173';
        res.redirect(`${FRONTEND_URL_SAFE}/?payment=failed`);
    }
};

// --- PAYZY INTEGRATION ---

exports.generatePayzyPayload = async (req, res, next) => {
    try {
        const { orderId, customerDetails } = req.body;
        const customer = customerDetails || {};
        const asString = (value, fallback = '') => {
            const cleaned = String(value ?? '').trim();
            return cleaned.length > 0 ? cleaned : fallback;
        };

        if (!PAYZY_SECRET_KEY || !PAYZY_SHOP_ID) {
            logger.error('Payzy configuration missing in environment variables!');
            return res.status(500).json({ success: false, error: 'Payzy payment gateway is not properly configured.' });
        }

        if (!orderId) {
            return res.status(400).json({ success: false, error: 'Missing orderId' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, error: 'Order not found' });
        }
        if (order.paymentMethod && order.paymentMethod !== 'payzy') {
            return res.status(400).json({ success: false, error: 'Order is not a Payzy order' });
        }
        if (['paid', 'completed', 'refunded'].includes(order.paymentStatus) || order.orderStatus === 'cancelled') {
            return res.status(409).json({ success: false, error: 'Order is not payable' });
        }
        
        const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
        
        const x_test_mode = asString(PAYZY_TEST_MODE, 'on');
        const x_shopid = asString(PAYZY_SHOP_ID, '');
        const effectiveAmount = Number(order.totalAmount);

        if (!Number.isFinite(effectiveAmount) || effectiveAmount <= 0) {
            logger.warn(`Payzy payload rejected for order ${orderId}: invalid amount (orderTotal=${order.totalAmount})`);
            return res.status(400).json({ success: false, error: 'Invalid order amount for Payzy' });
        }

        const x_amount = asString(effectiveAmount.toFixed(2), '0.00');
        const x_order_id = asString(orderId, '');
        const x_response_url = asString(`${FRONTEND_URL}/?payment=payzy-callback`, '');
        
        const x_first_name = asString(customer.firstName, 'Customer');
        const x_last_name = asString(customer.lastName, 'Name');
        const x_company = asString('Vengase', 'Vengase');
        const x_address = asString(customer.address, 'Address');
        const x_country = asString(customer.country, 'Sri Lanka');
        const x_state = asString(customer.state, 'Western');
        const x_city = asString(customer.city, 'City');
        const x_zip = asString(customer.postalCode, '00000');
        const x_phone = asString(customer.contact, '000000000');
        const x_email = asString(customer.email, 'customer@example.com');

        logger.info(`Payzy payload amount resolved for order ${orderId}: ${x_amount}`);
        
        const x_ship_to_first_name = asString(x_first_name, 'Customer');
        const x_ship_to_last_name = asString(x_last_name, 'Name');
        const x_ship_to_company = asString(x_company, 'Vengase');
        const x_ship_to_address = asString(x_address, 'Address');
        const x_ship_to_country = asString(x_country, 'Sri Lanka');
        const x_ship_to_state = asString(x_state, 'Western');
        const x_ship_to_city = asString(x_city, 'City');
        const x_ship_to_zip = asString(x_zip, '00000');
        const x_freight = asString('0.00', '0.00');
        const x_platform = asString('custom', 'custom');
        const x_version = asString('1.0', '1.0');

        const list = "x_test_mode=" + x_test_mode +
            ",x_shopid=" + x_shopid +
            ",x_amount=" + x_amount +
            ",x_order_id=" + x_order_id +
            ",x_response_url=" + x_response_url +
            ",x_first_name=" + x_first_name +
            ",x_last_name=" + x_last_name +
            ",x_company=" + x_company +
            ",x_address=" + x_address +
            ",x_country=" + x_country +
            ",x_state=" + x_state +
            ",x_city=" + x_city +
            ",x_zip=" + x_zip +
            ",x_phone=" + x_phone +
            ",x_email=" + x_email +
            ",x_ship_to_first_name=" + x_ship_to_first_name +
            ",x_ship_to_last_name=" + x_ship_to_last_name +
            ",x_ship_to_company=" + x_ship_to_company +
            ",x_ship_to_address=" + x_ship_to_address +
            ",x_ship_to_country=" + x_ship_to_country +
            ",x_ship_to_state=" + x_ship_to_state +
            ",x_ship_to_city=" + x_ship_to_city +
            ",x_ship_to_zip=" + x_ship_to_zip +
            ",x_freight=" + x_freight +
            ",x_platform=" + x_platform +
            ",x_version" + x_version +
            ",signed_field_names=" + 
            "x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version,signed_field_names";
        
        const hash = crypto.createHmac('sha256', PAYZY_SECRET_KEY).update(list).digest('base64');
        
        const paymentMeta = {
            x_test_mode, x_shopid, x_amount, x_order_id, x_response_url,
            x_first_name, x_last_name, x_company, x_address, x_country,
            x_state, x_city, x_zip, x_phone, x_email,
            x_ship_to_first_name, x_ship_to_last_name, x_ship_to_company,
            x_ship_to_address, x_ship_to_country, x_ship_to_state, x_ship_to_city,
            x_ship_to_zip, x_freight, x_platform, x_version
        };

        // Persist payment metadata before redirecting (fail closed so paid orders can always be verified)
        try {
            const { getFirestore } = require('../../config/firebase');
            const db = getFirestore();
            let orderRef = db.collection('orders').doc(orderId);
            const doc = await orderRef.get();
            if (!doc.exists) {
                const snap = await db.collection('orders').where('orderId', '==', orderId).limit(1).get();
                if (!snap.empty) {
                    orderRef = snap.docs[0].ref;
                }
            }
            await orderRef.update({ paymentMeta });
        } catch (metaErr) {
            logger.error(`Could not persist Payzy paymentMeta for order ${orderId}: ${metaErr.message}`);
            return res.status(500).json({ success: false, error: 'Failed to prepare Payzy payment session. Please try again.' });
        }

        // Build Payload
        const payload = {
            ...paymentMeta,
            signed_field_names: "x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version,signed_field_names",
            signature: hash
        };

        const axios = require('axios');
        const response = await axios.post(`${PAYZY_API_BASE_URL}/checkout/custom-checkout`, payload, {
            timeout: 20000,
            headers: {
                'Content-Type': 'application/json'
            }
        });

        const payzyUrl = resolvePayzyCheckoutUrl(response?.data || {});

        if (payzyUrl) {
            logger.info(`Payzy checkout URL resolved for order ${orderId}: ${payzyUrl}`);
            res.status(200).json({
                success: true,
                url: payzyUrl,
                data: {
                    x_order_id,
                    x_amount,
                    x_test_mode,
                    responseShape: Object.keys(response?.data || {})
                }
            });
        } else {
            logger.error('Unexpected Payzy response shape (could not resolve checkout URL):', response.data);
            throw new Error('Invalid response from Payzy API');
        }
    } catch (error) {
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

        res.status(500).json({ success: false, error: upstreamMessage });
    }
};

exports.verifyPayzyPayment = async (req, res, next) => {
    try {
        const payload = { ...req.query, ...req.body };
        const rawOrderId = payload.x_order_id || payload.order_id || payload.orderId;
        const response_code = payload.response_code || payload.responseCode || payload.code;
        const signature = payload.signature || payload.sig || payload.hash;

        const asString = (value, fallback = '') => String(value ?? fallback).trim();
        const normalizedOrderId = normalizeOrderId(rawOrderId);

        if (!normalizedOrderId || !signature) {
            return res.status(400).json({ success: false, error: 'Missing parameters' });
        }

        const order = await Order.findById(normalizedOrderId);

        if (!order) {
            return res.status(404).json({ success: false, error: 'Order not found' });
        }

        const meta = order.paymentMeta;

        if (!meta) {
            return res.status(400).json({ success: false, error: 'Payment metadata not found for this order' });
        }

        const buildDatalist = (versionEquals) => "response_code=" + asString(response_code, '') +
            ",x_test_mode=" + asString(meta.x_test_mode, '') +
            ",x_shopid=" + asString(meta.x_shopid, '') +
            ",x_amount=" + asString(meta.x_amount, '') +
            ",x_order_id=" + asString(meta.x_order_id, '') +
            ",x_response_url=" + asString(meta.x_response_url, '') +
            ",x_first_name=" + asString(meta.x_first_name, '') +
            ",x_last_name=" + asString(meta.x_last_name, '') +
            ",x_company=" + asString(meta.x_company, '') +
            ",x_address=" + asString(meta.x_address, '') +
            ",x_country=" + asString(meta.x_country, '') +
            ",x_state=" + asString(meta.x_state, '') +
            ",x_city=" + asString(meta.x_city, '') +
            ",x_zip=" + asString(meta.x_zip, '') +
            ",x_phone=" + asString(meta.x_phone, '') +
            ",x_email=" + asString(meta.x_email, '') +
            ",x_ship_to_first_name=" + asString(meta.x_ship_to_first_name, '') +
            ",x_ship_to_last_name=" + asString(meta.x_ship_to_last_name, '') +
            ",x_ship_to_company=" + asString(meta.x_ship_to_company, '') +
            ",x_ship_to_address=" + asString(meta.x_ship_to_address, '') +
            ",x_ship_to_country=" + asString(meta.x_ship_to_country, '') +
            ",x_ship_to_state=" + asString(meta.x_ship_to_state, '') +
            ",x_ship_to_city=" + asString(meta.x_ship_to_city, '') +
            ",x_ship_to_zip=" + asString(meta.x_ship_to_zip, '') +
            ",x_freight=" + asString(meta.x_freight, '') +
            ",x_platform=" + asString(meta.x_platform, '') +
            (versionEquals ? ",x_version=" : ",x_version") + asString(meta.x_version, '') +
            ",signed_field_names=" + 
            "response_code,x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version,signed_field_names";

        if (!PAYZY_SECRET_KEY) {
            logger.error('Payzy verification rejected: PAYZY_SECRET_KEY is not configured');
            return res.status(500).json({ success: false, error: 'Payzy verification is not configured' });
        }

        const hash1 = crypto.createHmac('sha256', PAYZY_SECRET_KEY).update(buildDatalist(false)).digest('base64').replace(/\s/g, "+");
        const hash2 = crypto.createHmac('sha256', PAYZY_SECRET_KEY).update(buildDatalist(true)).digest('base64').replace(/\s/g, "+");
        const formattedReceivedSignature = String(signature).replace(/\s/g, "+");

        const effectiveOrderId = order.orderId || normalizedOrderId;

        if (safeEqual(hash1, formattedReceivedSignature) || safeEqual(hash2, formattedReceivedSignature)) {
            const rawCode = String(response_code ?? '').trim().toLowerCase();
            const isSuccess = rawCode === '00' || rawCode === '0' || rawCode === 'success' || rawCode === 'approved';

            if (isSuccess) {
                await Order.markPaymentPaid(effectiveOrderId);
                logger.info(`Payzy Order ${effectiveOrderId} payment marked as PAID and CONFIRMED`);
                
                // Send confirmation email to customer and admin
                try {
                    await sendOrderConfirmationEmails(effectiveOrderId);
                } catch (err) {
                    logger.error('[Payzy] Error sending confirmation email:', err);
                }
                
                return res.status(200).json({ success: true, payment_status: 'paid' });
            } else {
                await Order.markPaymentFailed(effectiveOrderId);
                logger.info(`Payzy Order ${effectiveOrderId} payment failed with code ${response_code}`);
                return res.status(200).json({ success: true, payment_status: 'failed' });
            }
        } else {
            logger.warn(`Payzy signature mismatch for order ${effectiveOrderId}`);
            return res.status(400).json({ success: false, error: 'Signature mismatch' });
        }
    } catch (error) {
        logger.error('Error in verifyPayzyPayment:', error);
        res.status(500).json({ success: false, error: 'Payment verification failed' });
    }
};

const getMintpayConfig = () => {
    return {
        merchantId: String(process.env.MINTPAY_MERCHANT_ID || '').trim(),
        apiToken: String(process.env.MINTPAY_API_TOKEN || '').trim(),
        baseUrl: String(process.env.MINTPAY_API_BASE_URL || 'https://app.mintpay.lk').trim().replace(/\/+$/, '')
    };
};

const formatMintpayDate = (d = new Date()) => {
    const date = d instanceof Date ? d : new Date(d);
    const validDate = isNaN(date.getTime()) ? new Date() : date;
    const pad = (n) => String(n).padStart(2, '0');
    const YYYY = validDate.getFullYear();
    const MM = pad(validDate.getMonth() + 1);
    const DD = pad(validDate.getDate());
    const HH = pad(validDate.getHours());
    const mm = pad(validDate.getMinutes());
    const ss = pad(validDate.getSeconds());
    return `${YYYY}-${MM}-${DD} ${HH}:${mm}:${ss}`;
};

const extractMintpayErrorMessage = (data) => {
    if (!data) return null;
    if (data.errors && typeof data.errors === 'object') {
        const errParts = [];
        for (const [field, val] of Object.entries(data.errors)) {
            if (Array.isArray(val)) {
                errParts.push(`${field}: ${val.map(v => typeof v === 'object' ? JSON.stringify(v) : v).join(', ')}`);
            } else if (typeof val === 'object') {
                errParts.push(`${field}: ${JSON.stringify(val)}`);
            } else {
                errParts.push(`${field}: ${val}`);
            }
        }
        if (errParts.length > 0) {
            return errParts.join('; ');
        }
    }
    if (data.message && data.message !== 'client side error') {
        return data.message;
    }
    if (data.data && typeof data.data === 'string') {
        return data.data;
    }
    return data.error || data.message || null;
};

// --- MINTPAY INTEGRATION ---

exports.generateMintpayPayload = async (req, res, next) => {
    try {
        const { orderId, customerDetails } = req.body;
        const customer = customerDetails || {};
        const asCleanString = (value, fallback = '') => {
            const s = String(value ?? '').trim();
            return s.length > 0 ? s : fallback;
        };
        const config = getMintpayConfig();

        if (!config.merchantId || !config.apiToken) {
            logger.error('Mintpay config missing: MINTPAY_MERCHANT_ID and MINTPAY_API_TOKEN must be configured in .env');
            return res.status(500).json({
                success: false,
                error: 'Mintpay payment gateway is not properly configured on server.'
            });
        }

        if (!orderId) {
            return res.status(400).json({ success: false, error: 'Missing orderId' });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, error: 'Order not found' });
        }
        if (order.paymentMethod && order.paymentMethod !== 'mintpay') {
            return res.status(400).json({ success: false, error: 'Order is not a Mintpay order' });
        }
        if (['paid', 'completed', 'refunded'].includes(order.paymentStatus) || order.orderStatus === 'cancelled') {
            return res.status(409).json({ success: false, error: 'Order is not payable' });
        }

        const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
        const effectiveAmount = Number(order.totalAmount);

        if (!Number.isFinite(effectiveAmount) || effectiveAmount <= 0) {
            logger.warn(`Mintpay payload rejected for order ${orderId}: invalid amount`);
            return res.status(400).json({ success: false, error: 'Invalid order amount for Mintpay' });
        }

        // Extract customer IP address safely (strip only IPv4-mapped IPv6 prefix ::ffff:, preserve native IPv6)
        const rawIp = String(req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '127.0.0.1').trim();
        const clientIp = rawIp.replace(/^::ffff:/i, '') || '127.0.0.1';

        // Clean customer telephone
        const rawPhone = customer.contact || order.phone || '0770000000';
        let cleanPhone = String(rawPhone).replace(/[^0-9]/g, '');
        if (cleanPhone.startsWith('94') && cleanPhone.length > 9) {
            cleanPhone = '0' + cleanPhone.slice(2);
        } else if (!cleanPhone.startsWith('0') && cleanPhone.length === 9) {
            cleanPhone = '0' + cleanPhone;
        }
        if (!cleanPhone || cleanPhone.length < 9) {
            cleanPhone = '0770000000';
        }

        // Validate and clean email
        const rawEmail = asCleanString(customer.email || order.userEmail, 'customer@vengase.com');
        const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail);
        const customerEmail = isValidEmail ? rawEmail : 'customer@vengase.com';

        const nowFormatted = formatMintpayDate(new Date());
        const orderCreatedDate = order.createdAt?._seconds || order.createdAt?.seconds
            ? formatMintpayDate(new Date((order.createdAt._seconds || order.createdAt.seconds) * 1000))
            : (order.createdAt ? formatMintpayDate(new Date(order.createdAt)) : nowFormatted);

        // Always use authoritative items saved on the order
        const orderItems = (Array.isArray(order.items) && order.items.length > 0) ? order.items : [];
        const formattedProducts = orderItems.map((item, idx) => {
            const rawPrice = Number(item.price);
            const itemPrice = (Number.isFinite(rawPrice) && rawPrice > 0) ? rawPrice : 1;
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

        // If no products found, create a fallback product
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
            success_url: `${FRONTEND_URL}/?payment=mintpay-callback&status=success&order_id=${encodeURIComponent(orderId)}`,
            fail_url: `${FRONTEND_URL}/?payment=mintpay-callback&status=failed&order_id=${encodeURIComponent(orderId)}`,
            products: formattedProducts
        };

        logger.info(`[Mintpay] Sending order submission for order ${orderId}, total: ${mintpayPayload.total_price}, target: ${config.baseUrl}`);

        const axios = require('axios');
        const response = await axios.post(`${config.baseUrl}/api/v2/purchase/merchant-gateway/`, mintpayPayload, {
            timeout: 20000,
            headers: {
                'Authorization': `Token ${config.apiToken}`,
                'Content-Type': 'application/json'
            }
        });

        const responseData = response?.data;
        const purchaseId = responseData?.data?.id || responseData?.data?.uid;
        const checkoutLink = responseData?.data?.checkout_link;

        if (checkoutLink && purchaseId) {
            logger.info(`[Mintpay] Order submission success for ${orderId}, purchaseId: ${purchaseId}, checkout: ${checkoutLink}`);

            // Persist paymentMeta in Firestore order (fail closed so paid orders can always be verified/reconciled)
            try {
                const { getFirestore } = require('../../config/firebase');
                const db = getFirestore();
                let orderRef = db.collection('orders').doc(orderId);
                const doc = await orderRef.get();
                if (!doc.exists) {
                    const snap = await db.collection('orders').where('orderId', '==', orderId).limit(1).get();
                    if (!snap.empty) {
                        orderRef = snap.docs[0].ref;
                    }
                }
                const existingIds = Array.isArray(order.paymentMeta?.mintpay_purchase_ids)
                    ? order.paymentMeta.mintpay_purchase_ids
                    : (order.paymentMeta?.mintpay_purchase_id ? [order.paymentMeta.mintpay_purchase_id] : []);
                const mintpayPurchaseIds = Array.from(new Set([...existingIds, purchaseId]));
                await orderRef.update({
                    paymentMeta: {
                        ...(order.paymentMeta || {}),
                        mintpay_purchase_id: purchaseId,
                        mintpay_purchase_ids: mintpayPurchaseIds,
                        merchant_id: config.merchantId,
                        submitted_at: new Date()
                    }
                });
            } catch (metaErr) {
                logger.error(`Could not persist Mintpay paymentMeta for order ${orderId}: ${metaErr.message}`);
                return res.status(500).json({
                    success: false,
                    error: 'Failed to prepare Mintpay payment session. Please try again.'
                });
            }

            return res.status(200).json({
                success: true,
                url: checkoutLink,
                purchase_id: purchaseId,
                order_id: orderId
            });
        } else {
            logger.error('[Mintpay] Order Submission response missing checkout_link:', responseData);
            throw new Error(responseData?.message || 'Invalid response from Mintpay API');
        }
    } catch (error) {
        const upstreamError = extractMintpayErrorMessage(error?.response?.data);
        const upstreamMessage = upstreamError || error?.message || 'Mintpay payment setup failed';

        logger.error('[Mintpay] Error in generateMintpayPayload:', {
            message: error?.message,
            code: error?.code,
            status: error?.response?.status,
            data: error?.response?.data,
            parsedError: upstreamMessage
        });

        res.status(500).json({ success: false, error: upstreamMessage });
    }
};

const MINTPAY_STORED_PURCHASE_ID = (order) => String(order?.paymentMeta?.mintpay_purchase_id || order?.paymentMeta?.purchase_id || '').trim();

/**
 * Checks one order against Mintpay's status API and settles it.
 * Mintpay has no webhook, so this runs on browser return AND from the background reconciler.
 * Rules match Mintpay's official plugin: only "Approved" is paid ("Rejected" is also
 * returned for still-pending purchases), and data.total_price must match the order within 0.01.
 * Never marks an order failed: anything not approved stays pending for the next check.
 */
const reconcileMintpayOrder = async (order) => {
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
    const purchaseId = MINTPAY_STORED_PURCHASE_ID(order);
    if (!purchaseId) return { payment_status: 'pending', reason: 'no_purchase_recorded' };

    const axios = require('axios');
    // Trailing slash is required: the slash-less path 301-redirects.
    const statusResponse = await axios.get(`${config.baseUrl}/api/v2/purchase/merchant-gateway/status-purchase/`, {
        params: { merchant_id: config.merchantId, purchase_id: purchaseId },
        headers: { 'Authorization': `Token ${config.apiToken}`, 'Content-Type': 'application/json' },
        timeout: 20000,
        validateStatus: (code) => (code >= 200 && code < 300) || code === 404
    });

    const data = statusResponse?.data?.data || {};
    const status = typeof data.status === 'string' ? data.status.trim() : '';
    logger.info(`[Mintpay] Status for order ${effectiveOrderId} (purchase ${purchaseId}): ${status || 'none'} (http ${statusResponse?.status})`);

    if (status.toLowerCase() !== 'approved') return { payment_status: 'pending' };

    const paidAmount = Number(data.total_price);
    const expectedAmount = Number(order.totalAmount);
    if (!Number.isFinite(paidAmount) || !Number.isFinite(expectedAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
        const reason = `Mintpay approved ${Number.isFinite(paidAmount) ? paidAmount.toFixed(2) : 'unknown amount'} but order total is ${Number.isFinite(expectedAmount) ? expectedAmount.toFixed(2) : 'unknown'}`;
        logger.warn(`[Mintpay] Order ${effectiveOrderId} needs manual review: ${reason}`);
        await Order.flagPaymentReview(effectiveOrderId, reason);
        return { payment_status: 'pending', review_required: true };
    }

    await Order.markPaymentPaid(effectiveOrderId);
    logger.info(`Mintpay Order ${effectiveOrderId} payment marked as PAID and CONFIRMED`);
    let emails = null;
    try {
        emails = await sendOrderConfirmationEmails(effectiveOrderId);
    } catch (err) {
        logger.error('[Mintpay] Error sending confirmation email:', err);
    }
    return { payment_status: 'paid', ...(emails?.success === false ? { emails_pending: true } : {}) };
};
exports.reconcileMintpayOrder = reconcileMintpayOrder;

exports.verifyMintpayPayment = async (req, res, next) => {
    try {
        const payload = { ...req.query, ...req.body };
        const normalizedOrderId = normalizeOrderId(payload.order_id || payload.orderId || payload.x_order_id);
        const clientPurchaseId = String(payload.purchase_id || payload.purchaseId || payload.id || '').trim();

        if (!normalizedOrderId) {
            return res.status(400).json({ success: false, error: 'Missing order_id for Mintpay verification' });
        }
        const order = await Order.findById(normalizedOrderId);
        if (!order) {
            return res.status(404).json({ success: false, error: 'Order not found' });
        }
        // Only trust the purchase saved at checkout; a client-supplied id could belong to another paid order.
        const storedPurchaseId = MINTPAY_STORED_PURCHASE_ID(order);
        if (!storedPurchaseId) {
            return res.status(400).json({ success: false, error: 'No Mintpay purchase recorded for this order' });
        }
        if (clientPurchaseId && clientPurchaseId !== storedPurchaseId) {
            logger.warn(`[Mintpay] purchase_id mismatch for order ${normalizedOrderId}`);
            return res.status(400).json({ success: false, error: 'Purchase does not match this order' });
        }

        const result = await reconcileMintpayOrder({ ...order, orderId: order.orderId || normalizedOrderId });
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        logger.error('[Mintpay] Error in verifyMintpayPayment:', {
            message: error?.message,
            status: error?.response?.status,
            data: error?.response?.data
        });
        res.status(500).json({ success: false, error: 'Mintpay payment verification failed' });
    }
};

// ==========================================
// ONEPAY INTEGRATION
// ==========================================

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

exports.generateOnepayPayload = async (req, res, next) => {
    try {
        const { customerDetails } = req.body;
        const orderId = normalizeOrderId(req.body.orderId);

        if (!orderId) {
            return res.status(400).json({ success: false, error: 'Order ID and amount are required' });
        }

        const order = await Order.findById(orderId);
        if (!order || order.paymentMethod !== 'onepay') {
            return res.status(404).json({ success: false, error: 'OnePay order not found' });
        }
        if (['paid', 'completed', 'refunded'].includes(order.paymentStatus) || order.orderStatus === 'cancelled') {
            return res.status(409).json({ success: false, error: 'Order is not payable' });
        }
        const amount = Number(order.totalAmount);
        if (!Number.isFinite(amount) || amount <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid order amount' });
        }
        const config = getOnepayConfig();
        const formattedAmount = amount.toFixed(2);
        const asCleanString = (value, fallback = '') => {
            const cleaned = String(value ?? '').trim();
            return cleaned.length > 0 ? cleaned : fallback;
        };
        const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
        const currency = 'LKR';

        // Hash Formula: SHA256(app_id + currency + amount + HASH_SALT)
        const dataToHash = `${config.appId}${currency}${formattedAmount}${config.hashSalt}`;
        const hash = crypto.createHash('sha256').update(dataToHash).digest('hex');

        const firstName = asCleanString(customerDetails?.firstName || customerDetails?.name, 'Customer');
        const lastName = asCleanString(customerDetails?.lastName, '');
        const customerEmail = asCleanString(order.userEmail);
        const rawPhone = String(order.phone || customerDetails?.contact || customerDetails?.phone || '').replace(/[^+\d]/g, '').replace(/^\+940/, '+94');
        const cleanPhone = rawPhone.startsWith('+') ? rawPhone
            : rawPhone.startsWith('00') ? '+' + rawPhone.slice(2)
            : rawPhone.startsWith('94') ? '+' + rawPhone
            : '+94' + rawPhone.replace(/^0/, '');

        if (!/^\+[1-9]\d{7,14}$/.test(cleanPhone)) {
            return res.status(422).json({ success: false, error: 'Please enter a valid phone number including the country code.' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
            return res.status(422).json({ success: false, error: 'Please enter a valid email address.' });
        }

        let frontendUrl;
        try { frontendUrl = new URL(FRONTEND_URL); } catch (_) { /* Validated below. */ }
        if (frontendUrl?.protocol !== 'https:') {
            return res.status(500).json({ success: false, error: 'OnePay requires an HTTPS storefront return URL. Please contact the store.' });
        }

        const redirectUrl = `${FRONTEND_URL}/checkout?payment=onepay-callback&order_id=${encodeURIComponent(orderId)}`;

        const onepayPayload = {
            app_id: config.appId,
            // Match OnePay's official SDK: identical two-decimal strings in body and hash.
            amount: formattedAmount,
            currency: currency,
            hash: hash,
            reference: String(orderId),
            customer_first_name: firstName,
            customer_last_name: lastName || firstName,
            customer_phone_number: cleanPhone,
            customer_email: customerEmail,
            transaction_redirect_url: redirectUrl,
            additionalData: JSON.stringify({ order_id: orderId })
        };

        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': config.appToken
        };

        logger.info(`[OnePay] Requesting checkout link for order ${orderId}, amount: ${formattedAmount}`);

        const axios = require('axios');
        const response = await axios.post(`${config.baseUrl}/v3/checkout/link/`, onepayPayload, {
            headers,
            timeout: 20000
        });

        const responseData = response?.data;
        logger.info(`[OnePay] Checkout response for order ${orderId}: ${JSON.stringify({
            status: responseData?.status,
            message: responseData?.message
        })}`);

        const checkoutUrl = responseData?.data?.gateway?.redirect_url || responseData?.data?.gateway_url || responseData?.data?.redirect_url || responseData?.data?.payment_url || responseData?.redirect_url || responseData?.gateway_url || responseData?.url;
        const transactionId = responseData?.data?.ipg_transaction_id || responseData?.data?.transaction_id || responseData?.ipg_transaction_id || responseData?.transaction_id;

        if (checkoutUrl && transactionId) {
            // Persist paymentMeta in Firestore
            try {
                const { getFirestore } = require('../../config/firebase');
                const db = getFirestore();
                let orderRef = db.collection('orders').doc(orderId);
                const doc = await orderRef.get();
                if (!doc.exists) {
                    const snap = await db.collection('orders').where('orderId', '==', orderId).limit(1).get();
                    if (!snap.empty) {
                        orderRef = snap.docs[0].ref;
                    }
                }
                const existingTxIds = Array.isArray(order.paymentMeta?.onepay_transaction_ids)
                    ? order.paymentMeta.onepay_transaction_ids
                    : (order.paymentMeta?.onepay_transaction_id ? [order.paymentMeta.onepay_transaction_id] : []);
                const onepayTransactionIds = Array.from(new Set([...existingTxIds, transactionId]));
                await orderRef.update({
                    paymentMethod: 'onepay',
                    paymentMeta: {
                        ...(order.paymentMeta || {}),
                        onepay_transaction_id: transactionId,
                        onepay_transaction_ids: onepayTransactionIds,
                        onepay_initiated_at: new Date()
                    }
                });
            } catch (metaErr) {
                throw new Error(`Could not save OnePay transaction for order ${orderId}`);
            }

            return res.status(200).json({
                success: true,
                url: checkoutUrl,
                transaction_id: transactionId,
                order_id: orderId
            });
        } else {
            logger.error('[OnePay] Response missing checkout URL:', responseData);
            const gatewayError = new Error(responseData?.message || responseData?.error || 'Invalid response from OnePay API');
            gatewayError.response = { status: response.status, data: responseData };
            throw gatewayError;
        }
    } catch (error) {
        // The file logger prints only the message, so serialize diagnostics into it.
        // Keep request credentials and customer values out of the log.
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
        res.status(error?.response ? 502 : 500).json({
            success: false,
            error: error?.response?.data?.message || error?.message || 'Failed to initiate OnePay payment',
            ...(error?.response ? { code: 'ONEPAY_CHECKOUT_REJECTED' } : {})
        });
    }
};

// Both browser returns and webhooks verify the transaction saved at checkout.
const verifyStoredOnepayPayment = async (order, incomingTransactionId) => {
    if (order.paymentStatus === 'refunded') return { success: false, payment_status: 'refunded' };
    const latestTxId = order.paymentMeta?.onepay_transaction_id;
    const knownTxIds = Array.isArray(order.paymentMeta?.onepay_transaction_ids)
        ? order.paymentMeta.onepay_transaction_ids
        : (latestTxId ? [latestTxId] : []);

    let transactionId = latestTxId;
    if (incomingTransactionId) {
        if (!knownTxIds.includes(incomingTransactionId)) {
            return { success: false, payment_status: order.paymentStatus || 'pending' };
        }
        transactionId = incomingTransactionId;
    }
    if (!transactionId) {
        return { success: false, payment_status: order.paymentStatus || 'pending' };
    }
    if (!['paid', 'completed'].includes(order.paymentStatus)) {
        const config = getOnepayConfig();
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': config.appToken
        };
        const response = await require('axios').post(`${config.baseUrl}/v3/transaction/status/`, {
            app_id: config.appId,
            onepay_transaction_id: transactionId
        }, { headers, timeout: 20000 });
        const data = response?.data?.data || response?.data;
        // The outer status=200 means the API call worked, not that money was received.
        const paid = data?.status === true &&
            data.ipg_transaction_id === transactionId && data.currency === 'LKR' &&
            Number.isFinite(Number(data.amount)) &&
            Math.round(Number(data.amount) * 100) === Math.round(Number(order.totalAmount) * 100);
        if (!paid) return { success: false, payment_status: order.paymentStatus || 'pending' };
        await Order.confirmOnepayPayment(order.orderId, transactionId);
    }
    // Also retry outstanding emails on repeat callbacks / browser returns.
    const emails = await sendOrderConfirmationEmails(order.orderId);
    return { success: true, payment_status: 'paid', ...(emails?.success === false ? { emails_pending: true } : {}) };
};

exports.onepayCallback = async (req, res) => {
    try {
        const body = { ...req.query, ...req.body };
        const transactionId = String(body.transaction_id || body.ipg_transaction_id || body.data?.transaction_id || '').trim();
        if (!transactionId) return res.status(400).json({ success: false, error: 'Transaction ID required' });
        // Resolve by stored transaction IDs array first (handles retries), with fallback to legacy single field
        const { getFirestore } = require('../../config/firebase');
        const ordersCol = getFirestore().collection('orders');
        let snap = await ordersCol
            .where('paymentMeta.onepay_transaction_ids', 'array-contains', transactionId).limit(1).get();
        if (snap.empty) {
            snap = await ordersCol
                .where('paymentMeta.onepay_transaction_id', '==', transactionId).limit(1).get();
        }
        if (snap.empty) return res.status(404).json({ success: false, error: 'OnePay order not found' });
        const order = snap.docs[0].data();
        if (order.paymentMethod !== 'onepay') return res.status(400).json({ success: false, error: 'Invalid payment method' });
        const result = await verifyStoredOnepayPayment(order, transactionId);
        if (result.emails_pending) return res.status(503).json(result);
        return res.status(200).json(result);
    } catch (error) {
        logger.error('[OnePay] Callback verification failed:', error.message);
        // A non-2xx response allows the gateway to retry transient failures.
        return res.status(503).json({ success: false, error: 'Payment verification temporarily unavailable' });
    }
};

exports.verifyOnepayPayment = async (req, res) => {
    try {
        const payload = { ...req.query, ...req.body };
        const orderId = normalizeOrderId(payload.order_id || payload.orderId || payload.reference);
        if (!orderId) return res.status(400).json({ success: false, error: 'Order ID required' });
        const order = await Order.findById(orderId);
        if (!order || order.paymentMethod !== 'onepay') {
            return res.status(404).json({ success: false, error: 'OnePay order not found' });
        }
        const transactionId = String(payload.transaction_id || payload.ipg_transaction_id || payload.id || '').trim();
        return res.status(200).json(await verifyStoredOnepayPayment(order, transactionId));
    } catch (error) {
        logger.error('[OnePay] Payment verification failed:', error.message);
        return res.status(503).json({ success: false, error: 'OnePay payment verification temporarily unavailable' });
    }
};
