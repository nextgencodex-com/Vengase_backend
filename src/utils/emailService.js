const emailjs = require('@emailjs/nodejs');
const logger = require('./logger');
const Order = require('../models/Order');
const { getResendApiKey, escapeHtml, sendResendEmail } = require('./mailer');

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
    emailjsPrivateKey: process.env.EMAILJS_PRIVATE_KEY
  };
};

const resolveAbsoluteImageUrl = (rawUrl, config = getEmailConfig()) => {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) return config.defaultLogoUrl;
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  const base = cleaned.startsWith('/uploads/') ? config.apiPublicUrl : config.websiteLink.replace(/\/$/, '');
  return `${base}${cleaned.startsWith('/') ? '' : '/'}${cleaned}`;
};

const formatCurrency = (value) => {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
};

const getItemsSubtotal = (items = []) => {
  return items.reduce((sum, item) => {
    const price = Number(item?.price || 0);
    const qty = Number(item?.quantity || item?.units || 1);
    return sum + (Number.isFinite(price) ? price : 0) * (Number.isFinite(qty) ? qty : 1);
  }, 0);
};

const buildCustomerOrderTemplate = ({ orderId, customerEmail, items, deliveryFee, discountAmount = 0, promoCode = null, total }, config = getEmailConfig()) => {
  const rows = (items || []).map((item) => {
    const imageUrl = resolveAbsoluteImageUrl(item.img || item.imagePath || item.image, config);
    return `
      <table style="width: 100%; border-collapse: collapse">
        <tr style="vertical-align: top">
          <td style="padding: 24px 8px 0 4px; display: inline-block; width: max-content">
            <img style="height: 64px" height="64px" src="${escapeHtml(imageUrl)}" alt="item" />
          </td>
          <td style="padding: 24px 8px 0 8px; width: 100%">
            <div>${escapeHtml(item.name || 'Item')}</div>
            <div style="font-size: 14px; color: #888; padding-top: 4px">QTY: ${escapeHtml(item.quantity || item.units || 1)}</div>
          </td>
          <td style="padding: 24px 4px 0 0; white-space: nowrap">
            <strong>LKR ${formatCurrency(item.price)}</strong>
          </td>
        </tr>
      </table>
    `;
  }).join('');

  return `
<div
  style="
    font-family: system-ui, sans-serif, Arial;
    font-size: 14px;
    color: #333;
    padding: 14px 8px;
    background-color: #f5f5f5;
  "
>
  <div style="max-width: 600px; margin: auto; background-color: #fff">
    <div style="border-top: 6px solid #458500; padding: 16px">
      <a
        style="text-decoration: none; outline: none; margin-right: 8px; vertical-align: middle"
        href="${escapeHtml(config.websiteLink)}"
        target="_blank"
      >
        <img
          style="height: 32px; vertical-align: middle"
          height="32px"
          src="${escapeHtml(config.logoUrl)}"
          alt="logo"
        />
      </a>
      <span
        style="
          font-size: 16px;
          vertical-align: middle;
          border-left: 1px solid #333;
          padding-left: 8px;
        "
      >
        <strong>Thank You for Your Order</strong>
      </span>
    </div>
    <div style="padding: 0 16px">
      <p>We'll send you tracking information when the order ships.</p>
      <div
        style="
          text-align: left;
          font-size: 14px;
          padding-bottom: 4px;
          border-bottom: 2px solid #333;
        "
      >
        <strong>Order # ${escapeHtml(orderId)}</strong>
      </div>
      ${rows}
      <div style="padding: 24px 0">
        <div style="border-top: 2px solid #333"></div>
      </div>
      <table style="border-collapse: collapse; width: 100%; text-align: right">
        ${Number(discountAmount) > 0 ? `
        <tr>
          <td style="width: 60%"></td>
          <td>Discount${promoCode ? ` (${escapeHtml(promoCode)})` : ''}</td>
          <td style="padding: 8px; white-space: nowrap; color: #16a34a">- LKR ${formatCurrency(discountAmount)}</td>
        </tr>
        ` : ''}
        <tr>
          <td style="width: 60%"></td>
          <td>Delivery Fee</td>
          <td style="padding: 8px; white-space: nowrap">LKR ${formatCurrency(deliveryFee)}</td>
        </tr>
        <tr>
          <td style="width: 60%"></td>
          <td style="border-top: 2px solid #333">
            <strong style="white-space: nowrap">Order Total</strong>
          </td>
          <td style="padding: 16px 8px; border-top: 2px solid #333; white-space: nowrap">
            <strong>LKR ${formatCurrency(total)}</strong>
          </td>
        </tr>
      </table>
    </div>
  </div>
  <div style="max-width: 600px; margin: auto">
    <p style="color: #999">
      The email was sent to ${escapeHtml(customerEmail)}<br />
      You received this email because you placed the order
    </p>
  </div>
</div>
`;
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

const sendResendWithFallback = async ({ to, subject, html }, config = getEmailConfig()) => {
  const { result } = await sendResendEmail(
    { to, subject, html },
    { from: config.fromEmail, fallbackFrom: config.resendFallbackFrom, fallbackOnAnyError: false }
  );
  return result;
};

/**
 * Sends order confirmation email:
 * - Customer via EmailJS
 * - Admin via Resend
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
    const totalAmount = Number.isFinite(totalNumeric) ? `LKR ${totalNumeric.toFixed(2)}` : 'N/A';
    const itemsSubtotal = getItemsSubtotal(orderData.items || []);
    const discountAmount = Number(orderData.discountAmount || 0);
    const rawDeliveryFee = orderData.deliveryFee ?? orderData.shippingAmount;
    const hasExplicitDelivery = rawDeliveryFee !== undefined && rawDeliveryFee !== null && rawDeliveryFee !== '';
    const explicitDeliveryFee = hasExplicitDelivery ? Number(rawDeliveryFee) : NaN;
    const inferredDeliveryFee = Number.isFinite(totalNumeric)
      ? Math.max(0, totalNumeric - Math.max(0, itemsSubtotal - (Number.isFinite(discountAmount) ? discountAmount : 0)))
      : 0;
    const deliveryFee = Number.isFinite(explicitDeliveryFee) ? explicitDeliveryFee : inferredDeliveryFee;
    
    const itemsListHtml = orderData.items && orderData.items.length > 0
      ? `
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
          <thead>
            <tr style="border-bottom: 1px solid #ddd; text-align: left;">
              <th style="padding: 8px;">Item</th>
              <th style="padding: 8px;">Qty</th>
              <th style="padding: 8px;">Price</th>
            </tr>
          </thead>
          <tbody>
            ${orderData.items.map(item => `
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 8px;">${escapeHtml(item.name || 'Item')}</td>
                <td style="padding: 8px;">${escapeHtml(item.quantity || 1)}</td>
                <td style="padding: 8px;">${item.price ? `LKR ${parseFloat(item.price).toFixed(2)}` : 'N/A'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `
      : '<p>Items specific details are not available or it is a generic checkout.</p>';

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

    const orderSummaryHtml = `
      <div style="background-color: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
        <h3 style="margin-top: 0; border-bottom: 1px solid #ccc; padding-bottom: 5px;">Order Summary</h3>
        ${itemsListHtml}
        <p><strong>Items Subtotal:</strong> LKR ${formatCurrency(itemsSubtotal)}</p>
        ${discountAmount > 0 ? `<p><strong>Discount${orderData.promoCode ? ` (${escapeHtml(orderData.promoCode)})` : ''}:</strong> - LKR ${formatCurrency(discountAmount)}</p>` : ''}
        <p><strong>Delivery Fee:</strong> LKR ${formatCurrency(deliveryFee)}</p>
        <p><strong>Total Amount:</strong> ${escapeHtml(totalAmount)}</p>
        <p><strong>Payment Method:</strong> ${escapeHtml(orderData.paymentMethod ? orderData.paymentMethod.toUpperCase() : 'N/A')}</p>
        
        <h3 style="margin-top: 20px; border-bottom: 1px solid #ccc; padding-bottom: 5px;">Shipping Details</h3>
        <p style="margin: 5px 0;"><strong>Name:</strong> ${escapeHtml(customerName)}</p>
        <p style="margin: 5px 0;"><strong>Email:</strong> ${escapeHtml(customerEmail || 'Not provided')}</p>
        <p style="margin: 5px 0;"><strong>Phone:</strong> ${escapeHtml(phone)}</p>
        <p style="margin: 5px 0;"><strong>Address:</strong> ${escapeHtml(address)}</p>
      </div>
    `;

    // Build Email Subject and HTML for Customer
    const customerSubject = `Order Confirmation - #${orderId}`;
    const customerHtml = buildCustomerOrderTemplate({
      orderId,
      customerEmail: customerEmail || 'Not provided',
      items: orderData.items,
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
      website_link: config.websiteLink,
      logo_url: config.logoUrl,
      order_id: orderId,
      orders: (orderData.items || []).map((item) => ({
        image_url: resolveAbsoluteImageUrl(item.img || item.imagePath || item.image, config),
        name: item.name || 'Item',
        units: item.quantity || 1,
        price: formatCurrency(item.price)
      })),
      cost: {
        shipping: formatCurrency(deliveryFee),
        delivery_fee: formatCurrency(deliveryFee),
        discount: formatCurrency(discountAmount),
        promo_code: orderData.promoCode || '',
        tax: '',
        total: formatCurrency(orderData.totalAmount || 0)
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

    // 1. Try sending to Customer via EmailJS first
    if (!customerEmailSent && customerEmail && customerEmail !== 'customer@example.com') {
      try {
        if (hasEmailJsConfig) {
          console.log(`[EmailService] Sending customer email via EmailJS: ${customerEmail}`);
          const emailJsResponse = await emailjs.send(
            config.emailjsServiceId,
            config.emailjsTemplateId,
            emailjsTemplateParams,
            {
              publicKey: config.emailjsPublicKey,
              privateKey: config.emailjsPrivateKey
            }
          );
          customerEmailSent = true;
          logger.info(`Order email sent to customer via EmailJS: ${customerEmail}`);
          logger.info(`EmailJS response: ${emailJsResponse?.status} ${emailJsResponse?.text || ''}`);
        } else {
          logger.warn(`EmailJS not fully configured, will attempt Resend fallback for customer.`);
        }
      } catch (err) {
        console.error(`[EmailService] Error sending email to customer via EmailJS:`, err);
        logger.error(`Error sending customer email via EmailJS: ${err?.message || err}`);
        if (err?.stack) {
          logger.error(err.stack);
        }
      }

      // Customer fallback via Resend
      if (!customerEmailSent && resendApiKey) {
        try {
          console.log(`[EmailService] Attempting customer email fallback via Resend: ${customerEmail}`);
          const custRes = await sendResendWithFallback({
            to: customerEmail,
            subject: customerSubject,
            html: customerHtml
          }, config);
          const custMsgId = assertResendSuccess(custRes, 'Customer email fallback via Resend failed', customerEmail);
          customerEmailSent = true;
          logger.info(`Order email sent to customer via Resend fallback: ${customerEmail} (id: ${custMsgId})`);
        } catch (resendErr) {
          console.error(`[EmailService] Customer email fallback via Resend also failed:`, resendErr);
          logger.error(`Customer email fallback via Resend failed: ${resendErr?.message || resendErr}`);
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
          subject: `New Order Received - #${orderId}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
              <h2 style="color: #000;">New Order Received: #${orderId}</h2>
              <p>A new order has been placed on the store.</p>
              ${orderSummaryHtml}
              <p style="margin-top: 30px;">Please check the admin dashboard for more details and to fulfill this order.</p>
            </div>
          `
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
