require('dotenv').config();

const { Resend } = require('resend');
const emailjs = require('@emailjs/nodejs');
const {
  buildAdminOrderTemplate,
  formatCurrency,
  formatDisplayCurrency,
  formatOrderDate
} = require('../src/utils/emailTemplates');

const CUSTOMER_TARGET = process.env.TEST_CUSTOMER_EMAIL || 'himsaradecosta@gmail.com';
const ADMIN_TARGET = process.env.ADMIN_EMAIL || 'wevengase@gmail.com';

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

async function testEmailJsCustomer() {
  const serviceId = process.env.EMAILJS_SERVICE_ID;
  const templateId = process.env.EMAILJS_TEMPLATE_ID;
  const publicKey = process.env.EMAILJS_PUBLIC_KEY;
  const privateKey = process.env.EMAILJS_PRIVATE_KEY;

  console.log('\n[EMAILJS-CUSTOMER] Config');
  console.log(`EMAILJS_SERVICE_ID: ${serviceId || 'not-set'}`);
  console.log(`EMAILJS_TEMPLATE_ID: ${templateId || 'not-set'}`);
  console.log(`EMAILJS_PUBLIC_KEY: ${mask(publicKey)}`);
  console.log(`EMAILJS_PRIVATE_KEY: ${mask(privateKey)}`);

  if (!serviceId || !templateId || !publicKey || !privateKey) {
    return {
      ok: false,
      provider: 'emailjs',
      reason: 'Missing one or more EmailJS env vars: EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, EMAILJS_PUBLIC_KEY, EMAILJS_PRIVATE_KEY'
    };
  }

  try {
    const templateParams = {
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
      },
      message: `EmailJS customer test at ${new Date().toISOString()}`
    };

    const response = await emailjs.send(serviceId, templateId, templateParams, {
      publicKey,
      privateKey
    });

    return {
      ok: true,
      provider: 'emailjs',
      status: response?.status,
      text: response?.text,
      raw: response
    };
  } catch (error) {
    return {
      ok: false,
      provider: 'emailjs',
      reason: error?.message || 'EmailJS send failed',
      raw: error
    };
  }
}

async function testResendAdmin() {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.FROM_EMAIL || 'Vengase <orders@vengase.com>';
  const fallbackFrom = process.env.RESEND_FALLBACK_FROM || 'onboarding@resend.dev';

  console.log('\n[RESEND-ADMIN] Config');
  console.log(`RESEND_API_KEY: ${mask(apiKey)}`);
  console.log(`FROM_EMAIL: ${from}`);

  if (!apiKey) {
    return {
      ok: false,
      provider: 'resend',
      reason: 'Missing RESEND_API_KEY'
    };
  }

  try {
    const resend = new Resend(apiKey);
    const adminHtml = buildAdminOrderTemplate({
      orderId: SAMPLE_ORDER_ID,
      customerName: 'Himsara De Costa',
      customerEmail: CUSTOMER_TARGET,
      phone: '+94 77 123 4567',
      shippingAddress: '12 Galle Road, Colombo 03, 00300, Sri Lanka',
      notes: 'Sample test order to preview the modern Admin template',
      paymentMethod: 'onepay',
      paymentStatus: 'paid',
      orderDate: new Date(),
      items: SAMPLE_ITEMS,
      subtotal: 11900,
      discountAmount: 500,
      promoCode: 'VENGASE500',
      deliveryFee: 399,
      total: 11799
    }, { websiteLink: WEBSITE_LINK, logoUrl: LOGO_URL });

    let response = await resend.emails.send({
      from,
      to: ADMIN_TARGET,
      subject: `New Order Received - #${SAMPLE_ORDER_ID}`,
      html: adminHtml
    });

    if (response?.error && String(response.error.message || '').toLowerCase().includes('domain is not verified')) {
      console.log(`[RESEND-ADMIN] Primary sender failed due to domain verification. Retrying with ${fallbackFrom} ...`);
      response = await resend.emails.send({
        from: fallbackFrom,
        to: ADMIN_TARGET,
        subject: `New Order Received - #${SAMPLE_ORDER_ID}`,
        html: adminHtml
      });
    }

    if (response?.error) {
      return {
        ok: false,
        provider: 'resend',
        reason: response.error.message || JSON.stringify(response.error),
        raw: response
      };
    }

    return {
      ok: !!response?.data?.id,
      provider: 'resend',
      messageId: response?.data?.id,
      raw: response
    };
  } catch (error) {
    return {
      ok: false,
      provider: 'resend',
      reason: error?.message || 'Resend send failed',
      raw: error
    };
  }
}

(async () => {
  console.log('=== Dual Email Provider Test ===');
  console.log(`Customer target (EmailJS): ${CUSTOMER_TARGET}`);
  console.log(`Admin target (Resend): ${ADMIN_TARGET}`);

  const emailjsResult = await testEmailJsCustomer();
  const resendResult = await testResendAdmin();

  console.log('\n=== Results ===');
  console.log('[EMAILJS-CUSTOMER]', emailjsResult.ok ? 'OK' : 'FAILED');
  if (emailjsResult.ok) {
    console.log('[EMAILJS-CUSTOMER] Status:', emailjsResult.status, emailjsResult.text || '');
  } else {
    console.log('[EMAILJS-CUSTOMER] Reason:', emailjsResult.reason);
  }

  console.log('[RESEND-ADMIN]', resendResult.ok ? 'OK' : 'FAILED');
  if (resendResult.ok) {
    console.log('[RESEND-ADMIN] Message ID:', resendResult.messageId || 'none');
  } else {
    console.log('[RESEND-ADMIN] Reason:', resendResult.reason);
  }

  process.exit(emailjsResult.ok && resendResult.ok ? 0 : 2);
})();
