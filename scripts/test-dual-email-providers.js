require('dotenv').config();

const { Resend } = require('resend');
const emailjs = require('@emailjs/nodejs');
const {
  buildCustomerOrderTemplate,
  buildAdminOrderTemplate,
  formatCurrency,
  formatDisplayCurrency,
  formatOrderDate
} = require('../src/utils/emailTemplates');

const CUSTOMER_TARGET = process.env.TEST_CUSTOMER_EMAIL || 'himsaradecosta@gmail.com';
const ADMIN_TARGET = process.env.ADMIN_EMAIL || 'wevengase@gmail.com';
const INCLUDE_EMAILJS = process.argv.includes('--test-emailjs');

const mask = (v) => {
  if (!v) return 'not-set';
  if (v.length < 8) return 'set';
  return `${v.slice(0, 4)}...${v.slice(-4)}`;
};

const WEBSITE_LINK = (process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
const LOGO_URL = process.env.EMAIL_LOGO_URL || `${WEBSITE_LINK}/images/logo.png`;
const SAMPLE_ORDER_ID = `TEST-${Date.now()}`;
const SAMPLE_ITEMS = [
  {
    name: 'Midnight Bomber Jacket',
    size: 'L',
    color: 'Black',
    quantity: 1,
    price: 7500,
    img: '/images/FeaturedProducts/prod4.png'
  },
  {
    name: 'Essential Structured Cap',
    size: 'One Size',
    color: 'Black',
    quantity: 2,
    price: 2200,
    img: '/images/FeaturedProducts/prod7.png'
  }
];

async function sendViaResend({ label, to, replyTo, subject, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>';
  const fallbackFrom = process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev';

  console.log(`\n[${label}] Config`);
  console.log(`RESEND_API_KEY: ${mask(apiKey)}`);
  console.log(`FROM_EMAIL: ${from}`);
  console.log(`TO: ${to} | REPLY_TO: ${replyTo || 'none'}`);

  if (!apiKey) {
    return { ok: false, provider: 'resend', reason: 'Missing RESEND_API_KEY' };
  }

  try {
    const resend = new Resend(apiKey);
    const payload = { from, to, subject, html };
    if (replyTo) payload.replyTo = replyTo;

    let response = await resend.emails.send(payload);

    if (response?.error && String(response.error.message || '').toLowerCase().includes('domain is not verified')) {
      console.log(`[${label}] Primary sender failed due to domain verification. Retrying with ${fallbackFrom} ...`);
      response = await resend.emails.send({ ...payload, from: fallbackFrom });
    }

    if (response?.error) {
      return {
        ok: false,
        provider: 'resend',
        reason: response.error.message || JSON.stringify(response.error)
      };
    }

    return {
      ok: !!response?.data?.id,
      provider: 'resend',
      messageId: response?.data?.id
    };
  } catch (error) {
    return { ok: false, provider: 'resend', reason: error?.message || 'Resend send failed' };
  }
}

async function testEmailJsFallback() {
  const serviceId = process.env.EMAILJS_SERVICE_ID;
  const templateId = process.env.EMAILJS_TEMPLATE_ID;
  const publicKey = process.env.EMAILJS_PUBLIC_KEY;
  const privateKey = process.env.EMAILJS_PRIVATE_KEY;

  if (!serviceId || !templateId || !publicKey || !privateKey) {
    return { ok: false, provider: 'emailjs', reason: 'Missing EmailJS env vars' };
  }

  try {
    const response = await emailjs.send(
      serviceId,
      templateId,
      {
        to_email: CUSTOMER_TARGET,
        email: CUSTOMER_TARGET,
        customer_email: CUSTOMER_TARGET,
        customer_name: 'Himsara De Costa',
        customer_first_name: 'Himsara',
        phone: '+94 77 123 4567',
        shipping_address: '12 Galle Road, Colombo 03, 00300, Sri Lanka',
        payment_method: 'OnePay',
        order_date: formatOrderDate(new Date()),
        item_count: 3,
        website_link: WEBSITE_LINK,
        logo_url: LOGO_URL,
        order_id: SAMPLE_ORDER_ID,
        orders: SAMPLE_ITEMS.map((item) => ({
          image_url: `${WEBSITE_LINK}${item.img}`,
          name: item.name,
          size: item.size,
          color: item.color,
          variant_label: `Size: ${item.size} · ${item.color}`,
          units: item.quantity,
          price: formatCurrency(item.price),
          display_price: formatDisplayCurrency(item.price),
          line_total: formatDisplayCurrency(item.price * item.quantity)
        })),
        cost: {
          subtotal: formatDisplayCurrency(11900),
          shipping: formatCurrency(399),
          display_shipping: `LKR ${formatDisplayCurrency(399)}`,
          delivery_fee: formatCurrency(399),
          discount: formatCurrency(500),
          display_discount: formatDisplayCurrency(500),
          has_discount: true,
          promo_code: 'VENGASE500',
          tax: '',
          total: formatCurrency(11799),
          display_total: formatDisplayCurrency(11799)
        }
      },
      { publicKey, privateKey }
    );
    return { ok: true, provider: 'emailjs', status: response?.status, text: response?.text };
  } catch (error) {
    return { ok: false, provider: 'emailjs', reason: error?.message || 'EmailJS send failed' };
  }
}

(async () => {
  console.log('=== Vengase Email Delivery Test (Resend Primary for Customer & Admin) ===');
  console.log(`Customer target (Resend): ${CUSTOMER_TARGET}`);
  console.log(`Admin target (Resend): ${ADMIN_TARGET}`);

  const sampleOrder = {
    orderId: SAMPLE_ORDER_ID,
    customerName: 'Himsara De Costa',
    customerEmail: CUSTOMER_TARGET,
    phone: '+94 77 123 4567',
    shippingAddress: '12 Galle Road, Colombo 03, 00300, Sri Lanka',
    notes: 'Sample test order to preview the modern Customer & Admin templates',
    paymentMethod: 'onepay',
    paymentStatus: 'paid',
    orderDate: new Date(),
    items: SAMPLE_ITEMS,
    subtotal: 11900,
    discountAmount: 500,
    promoCode: 'VENGASE500',
    deliveryFee: 399,
    total: 11799
  };

  const templateConfig = { websiteLink: WEBSITE_LINK, logoUrl: LOGO_URL };
  const customerHtml = buildCustomerOrderTemplate(sampleOrder, templateConfig);
  const adminHtml = buildAdminOrderTemplate(sampleOrder, templateConfig);

  const customerResult = await sendViaResend({
    label: 'RESEND-CUSTOMER',
    to: CUSTOMER_TARGET,
    replyTo: ADMIN_TARGET,
    subject: `Order Confirmed - #${SAMPLE_ORDER_ID} | Vengase`,
    html: customerHtml
  });

  const adminResult = await sendViaResend({
    label: 'RESEND-ADMIN',
    to: ADMIN_TARGET,
    replyTo: CUSTOMER_TARGET,
    subject: `New Order Received - #${SAMPLE_ORDER_ID}`,
    html: adminHtml
  });

  let emailjsResult = null;
  if (INCLUDE_EMAILJS) {
    emailjsResult = await testEmailJsFallback();
  }

  console.log('\n=== Results ===');
  console.log('[RESEND-CUSTOMER]', customerResult.ok ? `OK (id: ${customerResult.messageId})` : `FAILED (${customerResult.reason})`);
  console.log('[RESEND-ADMIN]', adminResult.ok ? `OK (id: ${adminResult.messageId})` : `FAILED (${adminResult.reason})`);
  if (emailjsResult) {
    console.log('[EMAILJS-FALLBACK]', emailjsResult.ok ? `OK (${emailjsResult.status} ${emailjsResult.text || ''})` : `FAILED (${emailjsResult.reason})`);
  }

  const allOk = customerResult.ok && adminResult.ok && (!emailjsResult || emailjsResult.ok);
  process.exitCode = allOk ? 0 : 2;
})();
