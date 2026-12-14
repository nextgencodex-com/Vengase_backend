const emailjs = require('@emailjs/nodejs');
const logger = require('./logger');
const Order = require('../models/Order');
const { getResendApiKey, sendResendEmail } = require('./mailer');
const {
  formatCurrency,
  formatDisplayCurrency,
  cleanVariantValue,
  pickItemImage,
  resolveAbsoluteImageUrl,
  formatPaymentMethodLabel,
  formatOrderDate,
  buildCustomerOrderTemplate,
  buildAdminOrderTemplate
} = require('./emailTemplates');

const getEmailConfig = () => {
  const websiteLink = process.env.WEBSITE_LINK || 'https://vengase.com';
  const apiPublicUrl = (process.env.API_PUBLIC_URL || 'https://api.vengase.com').replace(/\/$/, '');
  const defaultLogoUrl = `${websiteLink.replace(/\/$/, '')}/images/logo.png`;
  return {
    adminEmail: process.env.ADMIN_EMAIL || 'wevengase@gmail.com',
    fromEmail: process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>',
    resendFallbackFrom: process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev',
    websiteLink,
    apiPublicUrl,
    defaultLogoUrl,
    logoUrl: process.env.EMAIL_LOGO_URL || defaultLogoUrl,
    emailjsServiceId: process.env.EMAILJS_SERVICE_ID,
    emailjsTemplateId: process.env.EMAILJS_TEMPLATE_ID,
    emailjsPublicKey: process.env.EMAILJS_PUBLIC_KEY,
    emailjsPrivateKey: process.env.EMAILJS_PRIVATE_KEY,
    customerEmailProvider: String(process.env.CUSTOMER_EMAIL_PROVIDER || 'resend').trim().toLowerCase()
  };
};

const getItemsSubtotal = (items = []) => {
  return items.reduce((sum, item) => {
    const price = Number(item?.price || 0);
    const qty = Number(item?.quantity || item?.units || 1);
    return sum + (Number.isFinite(price) ? price : 0) * (Number.isFinite(qty) ? qty : 1);
  }, 0);
};

const assertResendSuccess = (response, label, recipient) => {
  if (!response) {
    throw new Error(`${label}: Empty response from Resend for ${recipient}`);
  }
  if (response.error) {
    const message = response.error.message || JSON.stringify(response.error);
    throw new Error(`${label}: ${message}`);
  }
  if (!response.data || !response.data.id) {
    throw new Error(`${label}: Missing message id for ${recipient}`);
  }
  return response.data.id;
};

const sendResendWithFallback = async ({ to, subject, html, replyTo }, config = getEmailConfig()) => {
  const payload = { to, subject, html };
  if (replyTo) {
    payload.replyTo = replyTo;
  }
  const { result } = await sendResendEmail(
    payload,
    { from: config.fromEmail, fallbackFrom: config.resendFallbackFrom, fallbackOnAnyError: false }
  );
  return result;
};

/**
 * Sends order confirmation emails:
 * - Customer: Resend primary (modern HTML from orders@vengase.com, replyTo admin) -> EmailJS automatic fallback
 *   (Set CUSTOMER_EMAIL_PROVIDER=emailjs in .env to flip Customer back to EmailJS primary anytime.)
 * - Admin: Resend primary (modern HTML with product photos) -> EmailJS automatic fallback
 * @param {String} orderId - Order ID
 */
const sendOrderConfirmationEmails = async (orderId, options = {}) => {
  try {
    const config = getEmailConfig();
    const resendApiKey = getResendApiKey();
    if (!resendApiKey && !config.emailjsServiceId) {
      logger.error('Neither Resend nor EmailJS are fully configured. Email sending skipped.');
      return { success: false };
    }

    console.log(`[EmailService] Attempting to send confirmation for order: ${orderId}`);
    if (/localhost|127\.0\.0\.1/i.test(config.logoUrl)) {
      logger.warn(`EMAIL_LOGO_URL is set to a local URL (${config.logoUrl}). External inboxes cannot load localhost images.`);
    }
    const orderData = await Order.findById(orderId);

    if (!orderData) {
      logger.error(`Order ${orderId} not found, cannot send email.`);
      return { success: false };
    }

    if (!options?.force && orderData.confirmationEmailSent) {
      logger.info(`[EmailService] Order confirmation emails already sent for order ${orderId}. Skipping duplicate.`);
      return { success: true };
    }

    console.log(`[EmailService] Found order data:`, JSON.stringify({
      userEmail: orderData.userEmail, 
      paymentMetaEmail: orderData.paymentMeta?.x_email,
      totalAmount: orderData.totalAmount
    }));

    const customerEmail = orderData.userEmail || 
                          orderData.customerEmail || 
                          orderData.email ||
                          orderData.customerDetails?.email ||
                          orderData.shippingAddress?.email ||
                          orderData.paymentMeta?.x_email ||
                          orderData.paymentMeta?.email;
    const customerName = orderData.userName || 
                         orderData.customerName ||
                         orderData.name ||
                         (orderData.customerDetails ? `${orderData.customerDetails.firstName || ''} ${orderData.customerDetails.lastName || ''}`.trim() : '') ||
                         (orderData.paymentMeta?.x_first_name ? `${orderData.paymentMeta.x_first_name} ${orderData.paymentMeta.x_last_name || ''}`.trim() : '') ||
                         'Customer';
    const totalNumeric = Number(orderData.totalAmount || 0);
    const itemsSubtotal = getItemsSubtotal(orderData.items || []);
    const discountAmount = Number(orderData.discountAmount || 0);
    const rawDeliveryFee = orderData.deliveryFee ?? orderData.shippingAmount;
    const hasExplicitDelivery = rawDeliveryFee !== undefined && rawDeliveryFee !== null && rawDeliveryFee !== '';
    const explicitDeliveryFee = hasExplicitDelivery ? Number(rawDeliveryFee) : NaN;
    const inferredDeliveryFee = Number.isFinite(totalNumeric)
      ? Math.max(0, totalNumeric - Math.max(0, itemsSubtotal - (Number.isFinite(discountAmount) ? discountAmount : 0)))
      : 0;
    const deliveryFee = Number.isFinite(explicitDeliveryFee) ? explicitDeliveryFee : inferredDeliveryFee;

    const phone = orderData.phone || orderData.paymentMeta?.x_phone || 'Not provided';

    // shippingAddress is an object { address, city, postalCode, country }
    let address = 'Not provided';
    if (orderData.shippingAddress && typeof orderData.shippingAddress === 'object') {
      const addrObj = orderData.shippingAddress;
      address = `${addrObj.address || ''}, ${addrObj.city || ''}, ${addrObj.postalCode || ''}, ${addrObj.country || ''}`.replace(/,\s*,/g, ',').replace(/(^,\s*)|(\s*,\s*$)/g, '');
    } else if (orderData.shippingAddress) {
      address = orderData.shippingAddress;
    } else if (orderData.paymentMeta?.x_address) {
      address = orderData.paymentMeta.x_address;
    }

    const paymentMethodLabel = formatPaymentMethodLabel(orderData.paymentMethod);
    const formattedOrderDate = formatOrderDate(orderData.createdAt || new Date());
    const customerFirstName = String(customerName || 'Customer').trim().split(/\s+/)[0] || 'Customer';
    const itemCount = (orderData.items || []).reduce((acc, item) => acc + Math.max(1, Number(item?.quantity || item?.units || 1) || 1), 0);

    // Build Email Subject and HTML for Customer & Admin
    const customerSubject = `Order Confirmed - #${orderId} | Vengase`;
    const customerHtml = buildCustomerOrderTemplate({
      orderId,
      customerName,
      customerEmail: customerEmail || 'Not provided',
      phone,
      shippingAddress: address,
      paymentMethod: orderData.paymentMethod,
      orderDate: orderData.createdAt,
      items: orderData.items,
      subtotal: itemsSubtotal,
      deliveryFee,
      discountAmount,
      promoCode: orderData.promoCode || null,
      total: orderData.totalAmount || 0
    }, config);

    const adminHtml = buildAdminOrderTemplate({
      orderId,
      customerName,
      customerEmail: customerEmail || 'Not provided',
      phone,
      shippingAddress: address,
      notes: orderData.notes || '',
      paymentMethod: orderData.paymentMethod,
      paymentStatus: orderData.paymentStatus,
      orderDate: orderData.createdAt,
      items: orderData.items,
      subtotal: itemsSubtotal,
      deliveryFee,
      discountAmount,
      promoCode: orderData.promoCode || null,
      total: orderData.totalAmount || 0
    }, config);

    const emailjsTemplateParams = {
      to_email: customerEmail,
      email: customerEmail,
      customer_email: customerEmail,
      customer_name: customerName,
      customer_first_name: customerFirstName,
      phone,
      shipping_address: address,
      payment_method: paymentMethodLabel,
      order_date: formattedOrderDate,
      item_count: itemCount,
      website_link: config.websiteLink,
      logo_url: config.logoUrl,
      order_id: orderId,
      orders: (orderData.items || []).map((item) => {
        const qty = Math.max(1, Number(item.quantity || item.units || 1) || 1);
        const unitPrice = Number(item.price || 0);
        const size = cleanVariantValue(item.size);
        const color = cleanVariantValue(item.color || item.selectedColor);
        const variantParts = [];
        if (size) variantParts.push(`Size: ${size}`);
        if (color) variantParts.push(color);
        return {
          image_url: resolveAbsoluteImageUrl(pickItemImage(item), config),
          name: item.name || 'Item',
          size,
          color,
          variant_label: variantParts.join(' · '),
          units: qty,
          price: formatCurrency(unitPrice),
          display_price: formatDisplayCurrency(unitPrice),
          line_total: formatDisplayCurrency(Number.isFinite(unitPrice) ? unitPrice * qty : 0)
        };
      }),
      cost: {
        subtotal: formatDisplayCurrency(itemsSubtotal),
        shipping: formatCurrency(deliveryFee),
        display_shipping: deliveryFee <= 0 ? 'FREE' : `LKR ${formatDisplayCurrency(deliveryFee)}`,
        delivery_fee: formatCurrency(deliveryFee),
        discount: formatCurrency(discountAmount),
        display_discount: formatDisplayCurrency(discountAmount),
        has_discount: discountAmount > 0,
        promo_code: orderData.promoCode || '',
        tax: '',
        total: formatCurrency(orderData.totalAmount || 0),
        display_total: formatDisplayCurrency(orderData.totalAmount || 0)
      },
      message: customerHtml
    };

    const hasEmailJsConfig = Boolean(
      config.emailjsServiceId &&
      config.emailjsTemplateId &&
      config.emailjsPublicKey &&
      config.emailjsPrivateKey
    );

    let customerEmailSent = !options?.force && orderData.customerConfirmationEmailSent === true;
    const validCustomerEmail = Boolean(customerEmail && customerEmail !== 'customer@example.com');

    const trySendCustomerViaResend = async (roleLabel) => {
      if (!resendApiKey) return false;
      try {
        console.log(`[EmailService] Sending customer email via Resend (${roleLabel}): ${customerEmail}`);
        const custRes = await sendResendWithFallback({
          to: customerEmail,
          replyTo: config.adminEmail,
          subject: customerSubject,
          html: customerHtml
        }, config);
        const custMsgId = assertResendSuccess(custRes, `Customer email via Resend (${roleLabel}) failed`, customerEmail);
        logger.info(`Order email sent to customer via Resend (${roleLabel}): ${customerEmail} (id: ${custMsgId})`);
        return true;
      } catch (resendErr) {
        console.error(`[EmailService] Customer email via Resend (${roleLabel}) failed:`, resendErr);
        logger.error(`Customer email via Resend (${roleLabel}) failed: ${resendErr?.message || resendErr}`);
        return false;
      }
    };

    const trySendCustomerViaEmailJs = async (roleLabel) => {
      if (!hasEmailJsConfig) {
        logger.warn(`EmailJS not fully configured for customer (${roleLabel}).`);
        return false;
      }
      try {
        console.log(`[EmailService] Sending customer email via EmailJS (${roleLabel}): ${customerEmail}`);
        const emailJsResponse = await emailjs.send(
          config.emailjsServiceId,
          config.emailjsTemplateId,
          emailjsTemplateParams,
          {
            publicKey: config.emailjsPublicKey,
            privateKey: config.emailjsPrivateKey
          }
        );
        logger.info(`Order email sent to customer via EmailJS (${roleLabel}): ${customerEmail}`);
        logger.info(`EmailJS response: ${emailJsResponse?.status} ${emailJsResponse?.text || ''}`);
        return true;
      } catch (err) {
        console.error(`[EmailService] Error sending email to customer via EmailJS (${roleLabel}):`, err);
        logger.error(`Error sending customer email via EmailJS (${roleLabel}): ${err?.message || err}`);
        if (err?.stack) {
          logger.error(err.stack);
        }
        return false;
      }
    };

    // 1. Send to Customer (Resend primary by default, automatic EmailJS fallback; overrideable via CUSTOMER_EMAIL_PROVIDER=emailjs)
    if (!customerEmailSent && validCustomerEmail) {
      if (config.customerEmailProvider === 'emailjs') {
        customerEmailSent = await trySendCustomerViaEmailJs('primary');
        if (!customerEmailSent) {
          customerEmailSent = await trySendCustomerViaResend('fallback');
        }
      } else {
        customerEmailSent = await trySendCustomerViaResend('primary');
        if (!customerEmailSent) {
          customerEmailSent = await trySendCustomerViaEmailJs('fallback');
        }
      }
    } else if (!customerEmailSent) {
      logger.warn(`Skipped sending order email to customer for ${orderId}: No valid email found or dummy email.`);
    }

    let adminEmailSent = !options?.force && orderData.adminConfirmationEmailSent === true;

    // 2. Try sending to Admin via Resend first
    if (!adminEmailSent && resendApiKey) {
      try {
        console.log(`[EmailService] Sending email to admin via Resend: ${config.adminEmail}`);
        const adminRes = await sendResendWithFallback({
          to: config.adminEmail,
          replyTo: validCustomerEmail ? customerEmail : undefined,
          subject: `New Order Received - #${orderId}`,
          html: adminHtml
        }, config);
        const adminMessageId = assertResendSuccess(adminRes, 'Admin email send failed', config.adminEmail);
        console.log(`[EmailService] Resend API Response (Admin):`, adminRes);
        adminEmailSent = true;
        logger.info(`Order email sent to admin via Resend: ${config.adminEmail}`);
        logger.info(`Admin email message id: ${adminMessageId}`);
      } catch (err) {
        console.error(`[EmailService] Error sending email to admin via Resend:`, err);
        logger.error(`Error sending admin email via Resend: ${err?.message || err}`);
        if (err?.stack) {
          logger.error(err.stack);
        }
      }
    }

    // Admin fallback via EmailJS
    if (!adminEmailSent && hasEmailJsConfig) {
      try {
        console.log(`[EmailService] Attempting admin email fallback via EmailJS: ${config.adminEmail}`);
        await emailjs.send(
          config.emailjsServiceId,
          config.emailjsTemplateId,
          {
            ...emailjsTemplateParams,
            to_email: config.adminEmail,
            email: config.adminEmail,
            customer_email: config.adminEmail,
            message: `[ADMIN NOTIFICATION] New order received: #${orderId}\n\n` + customerHtml
          },
          {
            publicKey: config.emailjsPublicKey,
            privateKey: config.emailjsPrivateKey
          }
        );
        adminEmailSent = true;
        logger.info(`Order email sent to admin via EmailJS fallback: ${config.adminEmail}`);
      } catch (adminEmailJsErr) {
        logger.error(`Admin email fallback via EmailJS failed: ${adminEmailJsErr?.message || adminEmailJsErr}`);
      }
    }

    if (customerEmailSent || adminEmailSent) {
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
        await orderRef.update({
          customerConfirmationEmailSent: customerEmailSent,
          adminConfirmationEmailSent: adminEmailSent,
          confirmationEmailSent: customerEmailSent && adminEmailSent,
          confirmationEmailSentAt: new Date()
        });
        logger.info(`[EmailService] Updated confirmationEmailSent flag for order ${orderId}`);
      } catch (flagErr) {
        logger.warn(`Could not update confirmationEmailSent flag for ${orderId}: ${flagErr.message}`);
      }
    }

    return { success: customerEmailSent && adminEmailSent };
  } catch (error) {
    console.error(`[EmailService] CRITICAL ERROR sending confirmation email:`, error);
    logger.error('Error sending confirmation email via Resend:', error);
    return { success: false };
  }
};

// Coalesce simultaneous webhook and browser-return sends within this server.
const pendingConfirmations = new Map();
module.exports = {
  sendOrderConfirmationEmails: (orderId, options = {}) => {
    if (pendingConfirmations.has(orderId)) return pendingConfirmations.get(orderId);
    const pending = sendOrderConfirmationEmails(orderId, options)
      .finally(() => pendingConfirmations.delete(orderId));
    pendingConfirmations.set(orderId, pending);
    return pending;
  }
};
