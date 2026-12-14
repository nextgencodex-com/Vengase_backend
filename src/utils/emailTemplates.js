const { escapeHtml } = require('./mailer');
const { toDate } = require('./timestamps');

const INVALID_IMAGE_VALUES = new Set(['', 'n/a', 'na', 'null', 'undefined', 'none']);

const formatCurrency = (value) => {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
};

const formatDisplayCurrency = (value) => {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return '0.00';
  return amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
};

const cleanVariantValue = (value) => {
  const str = String(value ?? '').trim();
  if (!str || INVALID_IMAGE_VALUES.has(str.toLowerCase())) return '';
  return str;
};

const pickItemImage = (item) => {
  if (!item || typeof item !== 'object') return '';
  const candidates = [
    item.img,
    item.imagePath,
    item.image,
    item.imageUrl,
    Array.isArray(item.images) ? item.images[0] : ''
  ];
  for (const raw of candidates) {
    const cleaned = String(raw ?? '').trim();
    if (cleaned && !INVALID_IMAGE_VALUES.has(cleaned.toLowerCase())) {
      return cleaned;
    }
  }
  return '';
};

const resolveAbsoluteImageUrl = (rawUrl, config = {}) => {
  const websiteLink = String(config.websiteLink || process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const apiPublicUrl = String(config.apiPublicUrl || process.env.API_PUBLIC_URL || 'https://api.vengase.com').replace(/\/$/, '');
  const defaultLogoUrl = config.defaultLogoUrl || `${websiteLink}/images/logo.png`;

  const cleaned = String(rawUrl ?? '').trim();
  if (!cleaned || INVALID_IMAGE_VALUES.has(cleaned.toLowerCase())) {
    return defaultLogoUrl;
  }
  if (/^https?:\/\//i.test(cleaned)) {
    return encodeURI(cleaned);
  }
  const normalizedPath = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  const base = normalizedPath.startsWith('/uploads/') ? apiPublicUrl : websiteLink;
  return encodeURI(`${base}${normalizedPath}`);
};

const formatPaymentMethodLabel = (method) => {
  const key = String(method || '').trim().toLowerCase();
  const labels = {
    onepay: 'OnePay',
    payzy: 'Payzy (Installments)',
    mintpay: 'Mintpay (Installments)',
    cod: 'Cash on Delivery',
    card: 'Card Payment'
  };
  return labels[key] || (key ? key.toUpperCase() : 'Online Payment');
};

const formatOrderDate = (dateInput) => {
  const date = toDate(dateInput) || new Date();
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Colombo'
    }).format(date);
  } catch (_) {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
};

const getPaymentStatusBadge = (paymentMethod, paymentStatus) => {
  const method = String(paymentMethod || '').trim().toLowerCase();
  const status = String(paymentStatus || '').trim().toLowerCase();
  if (['paid', 'completed'].includes(status)) {
    return {
      label: 'PAID',
      bg: '#052E16',
      border: '#166534',
      color: '#4ADE80'
    };
  }
  if (method === 'cod') {
    return {
      label: 'COD · COLLECT ON DELIVERY',
      bg: '#451A03',
      border: '#92400E',
      color: '#FBBF24'
    };
  }
  return {
    label: status ? status.toUpperCase() : 'CONFIRMED',
    bg: '#18181B',
    border: '#3F3F46',
    color: '#E4E4E7'
  };
};

const buildVariantBadgesHtml = (item, { highlightQty = false } = {}) => {
  const size = cleanVariantValue(item?.size);
  const color = cleanVariantValue(item?.color || item?.selectedColor);
  const qty = Math.max(1, Number(item?.quantity || item?.units || 1) || 1);
  const badges = [];

  if (size) {
    badges.push(
      `<span style="display:inline-block;padding:3px 8px;margin:4px 6px 0 0;background-color:#F4F4F5;border:1px solid #E4E4E7;border-radius:6px;font-size:11px;font-weight:600;color:#27272A;letter-spacing:0.2px;">Size: ${escapeHtml(size)}</span>`
    );
  }
  if (color) {
    badges.push(
      `<span style="display:inline-block;padding:3px 8px;margin:4px 6px 0 0;background-color:#F4F4F5;border:1px solid #E4E4E7;border-radius:6px;font-size:11px;font-weight:600;color:#27272A;letter-spacing:0.2px;">Color: ${escapeHtml(color)}</span>`
    );
  }
  if (highlightQty) {
    const isMulti = qty > 1;
    badges.push(
      `<span style="display:inline-block;padding:3px 8px;margin:4px 6px 0 0;background-color:${isMulti ? '#FEF3C7' : '#F4F4F5'};border:1px solid ${isMulti ? '#F59E0B' : '#E4E4E7'};border-radius:6px;font-size:11px;font-weight:700;color:${isMulti ? '#92400E' : '#27272A'};">Qty: ${escapeHtml(qty)}</span>`
    );
  }

  return badges.length > 0 ? `<div style="margin-top:4px;">${badges.join('')}</div>` : '';
};

const buildItemRowsHtml = (items, config, { isAdmin = false } = {}) => {
  const safeItems = Array.isArray(items) ? items : [];
  if (safeItems.length === 0) {
    return `
      <tr>
        <td style="padding:18px;text-align:center;color:#71717A;font-size:13px;background-color:#FAFAFA;border-radius:10px;">
          Order item details were not attached to this checkout record.
        </td>
      </tr>
    `;
  }

  return safeItems.map((item, idx) => {
    const imageUrl = resolveAbsoluteImageUrl(pickItemImage(item), config);
    const qty = Math.max(1, Number(item?.quantity || item?.units || 1) || 1);
    const unitPrice = Number(item?.price || 0);
    const lineTotal = Number.isFinite(unitPrice) ? unitPrice * qty : 0;
    const dividerStyle = idx < safeItems.length - 1 ? 'border-bottom:1px solid #F4F4F5;' : '';

    return `
      <tr>
        <td style="padding:16px 0;${dividerStyle}">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td width="80" valign="top" style="width:80px;padding-right:14px;">
                <img
                  src="${escapeHtml(imageUrl)}"
                  alt="${escapeHtml(item?.name || 'Product')}"
                  width="76"
                  height="92"
                  style="display:block;width:76px;height:92px;object-fit:cover;border-radius:10px;border:1px solid #E4E4E7;background-color:#F4F4F5;"
                />
              </td>
              <td valign="top" style="padding-right:10px;">
                <div style="font-size:15px;font-weight:700;color:#09090B;line-height:1.35;">
                  ${escapeHtml(item?.name || 'Item')}
                </div>
                ${buildVariantBadgesHtml(item, { highlightQty: isAdmin })}
                <div style="margin-top:6px;font-size:12px;color:#71717A;line-height:1.4;">
                  Qty ${escapeHtml(qty)} &times; LKR ${formatDisplayCurrency(unitPrice)}
                </div>
              </td>
              <td align="right" valign="top" style="white-space:nowrap;">
                <div style="font-size:15px;font-weight:700;color:#09090B;">
                  LKR ${formatDisplayCurrency(lineTotal)}
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    `;
  }).join('');
};

const buildTotalsCardHtml = ({ subtotal, discountAmount = 0, promoCode = null, deliveryFee = 0, total }) => {
  const numDiscount = Number(discountAmount || 0);
  const numDelivery = Number(deliveryFee || 0);
  const deliveryDisplay = numDelivery <= 0
    ? '<span style="color:#16A34A;font-weight:700;">FREE</span>'
    : `LKR ${formatDisplayCurrency(numDelivery)}`;

  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#FAFAFA;border:1px solid #E4E4E7;border-radius:12px;">
      <tr>
        <td style="padding:18px 20px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td style="padding:5px 0;font-size:13px;color:#52525B;">Subtotal</td>
              <td align="right" style="padding:5px 0;font-size:13px;font-weight:600;color:#18181B;white-space:nowrap;">LKR ${formatDisplayCurrency(subtotal)}</td>
            </tr>
            ${numDiscount > 0 ? `
            <tr>
              <td style="padding:5px 0;font-size:13px;color:#16A34A;font-weight:600;">Discount${promoCode ? ` (${escapeHtml(promoCode)})` : ''}</td>
              <td align="right" style="padding:5px 0;font-size:13px;font-weight:700;color:#16A34A;white-space:nowrap;">- LKR ${formatDisplayCurrency(numDiscount)}</td>
            </tr>
            ` : ''}
            <tr>
              <td style="padding:5px 0 12px 0;font-size:13px;color:#52525B;">Delivery Fee</td>
              <td align="right" style="padding:5px 0 12px 0;font-size:13px;font-weight:600;color:#18181B;white-space:nowrap;">${deliveryDisplay}</td>
            </tr>
            <tr>
              <td style="padding-top:14px;border-top:1px solid #E4E4E7;font-size:15px;font-weight:800;color:#09090B;letter-spacing:0.2px;">TOTAL</td>
              <td align="right" style="padding-top:14px;border-top:1px solid #E4E4E7;font-size:18px;font-weight:800;color:#09090B;white-space:nowrap;">LKR ${formatDisplayCurrency(total)}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  `;
};

const buildCustomerOrderTemplate = ({
  orderId,
  customerName = 'Customer',
  customerEmail = 'Not provided',
  phone = '',
  shippingAddress = '',
  paymentMethod = '',
  orderDate = null,
  items = [],
  subtotal,
  deliveryFee = 0,
  discountAmount = 0,
  promoCode = null,
  total = 0
}, config = {}) => {
  const websiteLink = String(config.websiteLink || process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const logoUrl = config.logoUrl || `${websiteLink}/images/logo.png`;
  const firstName = String(customerName || 'Customer').trim().split(/\s+/)[0] || 'Customer';
  const itemCount = (items || []).reduce((acc, item) => acc + Math.max(1, Number(item?.quantity || item?.units || 1) || 1), 0);
  const computedSubtotal = subtotal !== undefined
    ? Number(subtotal)
    : (items || []).reduce((sum, item) => sum + Number(item?.price || 0) * Math.max(1, Number(item?.quantity || item?.units || 1) || 1), 0);
  const paymentLabel = formatPaymentMethodLabel(paymentMethod);
  const formattedDate = formatOrderDate(orderDate);
  const year = new Date().getFullYear();

  const itemRowsHtml = buildItemRowsHtml(items, config, { isAdmin: false });
  const totalsHtml = buildTotalsCardHtml({
    subtotal: computedSubtotal,
    discountAmount,
    promoCode,
    deliveryFee,
    total
  });

  const hasAddress = shippingAddress && shippingAddress !== 'Not provided';
  const hasPhone = phone && phone !== 'Not provided';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Order Confirmation - #${escapeHtml(orderId)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#18181B;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    Thank you for your Vengase order #${escapeHtml(orderId)} — Total LKR ${formatDisplayCurrency(total)}. We'll send tracking details as soon as it ships.
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F4F5;border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#FFFFFF;border:1px solid #E4E4E7;border-radius:16px;overflow:hidden;border-collapse:separate;">
          <!-- Crisp Brand Header -->
          <tr>
            <td align="center" style="padding:22px 28px;background-color:#FFFFFF;border-bottom:1px solid #F4F4F5;">
              <a href="${escapeHtml(websiteLink)}" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="${escapeHtml(logoUrl)}" alt="VENGASE" height="28" style="display:block;height:28px;width:auto;border:0;" />
              </a>
            </td>
          </tr>

          <!-- Dark Streetwear Hero -->
          <tr>
            <td style="padding:32px 28px 28px 28px;background-color:#09090B;color:#FFFFFF;">
              <div style="display:inline-block;padding:5px 12px;background-color:#052E16;border:1px solid #166534;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:1.2px;color:#4ADE80;text-transform:uppercase;">
                &#10003; Order Confirmed
              </div>
              <h1 style="margin:16px 0 8px 0;font-size:24px;line-height:1.25;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">
                Thank you for your order, ${escapeHtml(firstName)}!
              </h1>
              <p style="margin:0 0 22px 0;font-size:14px;line-height:1.6;color:#A1A1AA;">
                We've received your order and our team is preparing it with care. We'll send you tracking updates as soon as your package is on its way.
              </p>

              <!-- Order Meta Bar -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#18181B;border:1px solid #27272A;border-radius:12px;">
                <tr>
                  <td style="padding:14px 16px;width:36%;border-right:1px solid #27272A;" valign="top">
                    <div style="font-size:10px;font-weight:700;letter-spacing:1px;color:#71717A;text-transform:uppercase;">Order No</div>
                    <div style="margin-top:4px;font-size:13px;font-weight:700;color:#FFFFFF;word-break:break-all;">#${escapeHtml(orderId)}</div>
                  </td>
                  <td style="padding:14px 16px;width:32%;border-right:1px solid #27272A;" valign="top">
                    <div style="font-size:10px;font-weight:700;letter-spacing:1px;color:#71717A;text-transform:uppercase;">Payment</div>
                    <div style="margin-top:4px;font-size:13px;font-weight:700;color:#FFFFFF;">${escapeHtml(paymentLabel)}</div>
                  </td>
                  <td style="padding:14px 16px;width:32%;" valign="top">
                    <div style="font-size:10px;font-weight:700;letter-spacing:1px;color:#71717A;text-transform:uppercase;">Placed On</div>
                    <div style="margin-top:4px;font-size:12px;font-weight:600;color:#E4E4E7;">${escapeHtml(formattedDate)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Order Items -->
          <tr>
            <td style="padding:28px 28px 12px 28px;background-color:#FFFFFF;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#71717A;text-transform:uppercase;margin-bottom:8px;">
                Items Ordered (${escapeHtml(itemCount)})
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                ${itemRowsHtml}
              </table>
            </td>
          </tr>

          <!-- Totals Breakdown -->
          <tr>
            <td style="padding:8px 28px 24px 28px;background-color:#FFFFFF;">
              ${totalsHtml}
            </td>
          </tr>

          ${(hasAddress || hasPhone) ? `
          <!-- Shipping Details -->
          <tr>
            <td style="padding:0 28px 24px 28px;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;border:1px solid #E4E4E7;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#71717A;text-transform:uppercase;margin-bottom:10px;">
                      Shipping Details
                    </div>
                    <div style="font-size:14px;font-weight:700;color:#09090B;margin-bottom:4px;">${escapeHtml(customerName)}</div>
                    ${hasAddress ? `<div style="font-size:13px;line-height:1.55;color:#52525B;">${escapeHtml(shippingAddress)}</div>` : ''}
                    ${hasPhone ? `<div style="font-size:13px;line-height:1.55;color:#52525B;margin-top:4px;">Phone: ${escapeHtml(phone)}</div>` : ''}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ` : ''}

          <!-- CTA -->
          <tr>
            <td align="center" style="padding:4px 28px 32px 28px;background-color:#FFFFFF;">
              <a href="${escapeHtml(websiteLink)}" target="_blank" style="display:inline-block;padding:14px 32px;background-color:#09090B;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;border-radius:999px;">
                Explore New Arrivals &rarr;
              </a>
            </td>
          </tr>

          <!-- Brand Footer -->
          <tr>
            <td align="center" style="padding:24px 28px;background-color:#09090B;color:#A1A1AA;">
              <p style="margin:0 0 8px 0;font-size:12px;line-height:1.6;color:#D4D4D8;">
                Need help with your order? Simply reply to this email or contact us at
                <a href="mailto:wevengase@gmail.com" style="color:#FFFFFF;font-weight:600;text-decoration:underline;">wevengase@gmail.com</a>
              </p>
              <p style="margin:0 0 12px 0;font-size:11px;color:#71717A;">
                Sent to ${escapeHtml(customerEmail)} because you placed an order at Vengase.
              </p>
              <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;color:#52525B;text-transform:uppercase;">
                &copy; ${year} VENGASE &middot; SRI LANKA
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

const buildAdminOrderTemplate = ({
  orderId,
  customerName = 'Customer',
  customerEmail = 'Not provided',
  phone = 'Not provided',
  shippingAddress = 'Not provided',
  notes = '',
  paymentMethod = '',
  paymentStatus = '',
  orderDate = null,
  items = [],
  subtotal = 0,
  deliveryFee = 0,
  discountAmount = 0,
  promoCode = null,
  total = 0
}, config = {}) => {
  const websiteLink = String(config.websiteLink || process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const logoUrl = config.logoUrl || `${websiteLink}/images/logo.png`;
  const adminOrdersUrl = `${websiteLink}/admin/orders`;
  const paymentLabel = formatPaymentMethodLabel(paymentMethod);
  const statusBadge = getPaymentStatusBadge(paymentMethod, paymentStatus);
  const formattedDate = formatOrderDate(orderDate);
  const itemCount = (items || []).reduce((acc, item) => acc + Math.max(1, Number(item?.quantity || item?.units || 1) || 1), 0);
  const cleanedNotes = String(notes || '').trim();
  const safePhoneHref = String(phone || '').replace(/[^\d+]/g, '');

  const itemRowsHtml = buildItemRowsHtml(items, config, { isAdmin: true });
  const totalsHtml = buildTotalsCardHtml({
    subtotal,
    discountAmount,
    promoCode,
    deliveryFee,
    total
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>New Order Received - #${escapeHtml(orderId)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#18181B;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    New ${escapeHtml(paymentLabel)} order #${escapeHtml(orderId)} from ${escapeHtml(customerName)} — LKR ${formatDisplayCurrency(total)} (${escapeHtml(itemCount)} items).
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F4F5;border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:620px;background-color:#FFFFFF;border:1px solid #E4E4E7;border-radius:16px;overflow:hidden;border-collapse:separate;">
          <!-- Brand + Admin Pill Bar -->
          <tr>
            <td style="padding:20px 28px;background-color:#FFFFFF;border-bottom:1px solid #F4F4F5;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                <tr>
                  <td align="left" valign="middle">
                    <a href="${escapeHtml(adminOrdersUrl)}" target="_blank" style="text-decoration:none;display:inline-block;">
                      <img src="${escapeHtml(logoUrl)}" alt="VENGASE" height="24" style="display:block;height:24px;width:auto;border:0;" />
                    </a>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:5px 11px;background-color:#09090B;color:#FFFFFF;border-radius:999px;font-size:10px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;">
                      Admin Order Alert
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Dark Command Summary Banner -->
          <tr>
            <td style="padding:26px 28px;background-color:#09090B;color:#FFFFFF;">
              <div style="margin-bottom:14px;">
                <span style="display:inline-block;padding:4px 11px;margin:0 6px 6px 0;background-color:${statusBadge.bg};border:1px solid ${statusBadge.border};border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.9px;color:${statusBadge.color};text-transform:uppercase;">
                  ${escapeHtml(statusBadge.label)}
                </span>
                <span style="display:inline-block;padding:4px 11px;margin:0 0 6px 0;background-color:#18181B;border:1px solid #3F3F46;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.6px;color:#E4E4E7;text-transform:uppercase;">
                  ${escapeHtml(paymentLabel)}
                </span>
              </div>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                <tr>
                  <td valign="bottom">
                    <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#71717A;text-transform:uppercase;">New Order Received</div>
                    <div style="margin-top:4px;font-size:22px;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">#${escapeHtml(orderId)}</div>
                    <div style="margin-top:4px;font-size:12px;color:#A1A1AA;">${escapeHtml(formattedDate)} &middot; ${escapeHtml(itemCount)} ${itemCount === 1 ? 'item' : 'items'}</div>
                  </td>
                  <td align="right" valign="bottom" style="white-space:nowrap;">
                    <div style="font-size:11px;font-weight:700;letter-spacing:1px;color:#71717A;text-transform:uppercase;">Order Value</div>
                    <div style="margin-top:4px;font-size:24px;font-weight:800;color:#4ADE80;">LKR ${formatDisplayCurrency(total)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Ordered Items with Product Photos -->
          <tr>
            <td style="padding:26px 28px 10px 28px;background-color:#FFFFFF;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#71717A;text-transform:uppercase;margin-bottom:8px;">
                Items to Pack (${escapeHtml(itemCount)})
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                ${itemRowsHtml}
              </table>
            </td>
          </tr>

          <!-- Totals Breakdown -->
          <tr>
            <td style="padding:8px 28px 24px 28px;background-color:#FFFFFF;">
              ${totalsHtml}
            </td>
          </tr>

          <!-- Customer & Shipping Dispatch Card -->
          <tr>
            <td style="padding:0 28px 24px 28px;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;border:1px solid #E4E4E7;border-radius:12px;overflow:hidden;">
                <tr>
                  <td style="padding:12px 20px;background-color:#FAFAFA;border-bottom:1px solid #E4E4E7;">
                    <span style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#52525B;text-transform:uppercase;">
                      Customer &amp; Delivery Details
                    </span>
                  </td>
                </tr>
                <tr>
                  <td style="padding:16px 20px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                      <tr>
                        <td width="110" valign="top" style="padding:5px 10px 5px 0;font-size:12px;font-weight:700;color:#71717A;text-transform:uppercase;">Customer</td>
                        <td valign="top" style="padding:5px 0;font-size:14px;font-weight:700;color:#09090B;">${escapeHtml(customerName)}</td>
                      </tr>
                      <tr>
                        <td width="110" valign="top" style="padding:5px 10px 5px 0;font-size:12px;font-weight:700;color:#71717A;text-transform:uppercase;">Phone</td>
                        <td valign="top" style="padding:5px 0;font-size:13px;color:#18181B;">
                          ${safePhoneHref
                            ? `<a href="tel:${escapeHtml(safePhoneHref)}" style="color:#09090B;font-weight:600;text-decoration:none;">${escapeHtml(phone)}</a>`
                            : escapeHtml(phone)}
                        </td>
                      </tr>
                      <tr>
                        <td width="110" valign="top" style="padding:5px 10px 5px 0;font-size:12px;font-weight:700;color:#71717A;text-transform:uppercase;">Email</td>
                        <td valign="top" style="padding:5px 0;font-size:13px;color:#18181B;">
                          ${customerEmail && customerEmail !== 'Not provided'
                            ? `<a href="mailto:${escapeHtml(customerEmail)}" style="color:#09090B;font-weight:600;text-decoration:underline;">${escapeHtml(customerEmail)}</a>`
                            : escapeHtml(customerEmail)}
                        </td>
                      </tr>
                      <tr>
                        <td width="110" valign="top" style="padding:5px 10px 5px 0;font-size:12px;font-weight:700;color:#71717A;text-transform:uppercase;">Address</td>
                        <td valign="top" style="padding:5px 0;font-size:13px;line-height:1.55;color:#27272A;">${escapeHtml(shippingAddress)}</td>
                      </tr>
                      ${cleanedNotes ? `
                      <tr>
                        <td width="110" valign="top" style="padding:8px 10px 5px 0;font-size:12px;font-weight:700;color:#71717A;text-transform:uppercase;">Notes</td>
                        <td valign="top" style="padding:8px 0 5px 0;font-size:13px;color:#92400E;font-weight:600;">${escapeHtml(cleanedNotes)}</td>
                      </tr>
                      ` : ''}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Action CTA -->
          <tr>
            <td align="center" style="padding:4px 28px 30px 28px;background-color:#FFFFFF;">
              <a href="${escapeHtml(adminOrdersUrl)}" target="_blank" style="display:inline-block;padding:14px 32px;background-color:#09090B;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;border-radius:999px;">
                Open Admin Orders Dashboard &rarr;
              </a>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td align="center" style="padding:18px 28px;background-color:#09090B;color:#71717A;font-size:11px;letter-spacing:0.4px;">
              VENGASE STORE AUTOMATION &middot; ADMIN ORDER NOTIFICATION
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

const buildAbandonedCartTemplate = ({
  customerName = 'there',
  customerEmail = '',
  items = [],
  subtotal = 0,
  checkoutUrl = ''
}, config = {}) => {
  const websiteLink = String(config.websiteLink || process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const logoUrl = config.logoUrl || `${websiteLink}/images/logo.png`;
  const targetUrl = checkoutUrl || `${websiteLink}/checkout`;
  const firstName = String(customerName || 'there').trim().split(/\s+/)[0] || 'there';
  const itemRowsHtml = buildItemRowsHtml(items, config, { isAdmin: false });
  const year = new Date().getFullYear();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>You Left Something Behind | VENGASE</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#18181B;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    Your Vengase pieces are waiting for you — complete your order before your size sells out.
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F4F5;border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#FFFFFF;border:1px solid #E4E4E7;border-radius:16px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="padding:22px 28px;background-color:#FFFFFF;border-bottom:1px solid #F4F4F5;">
              <a href="${escapeHtml(websiteLink)}" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="${escapeHtml(logoUrl)}" alt="VENGASE" height="28" style="display:block;height:28px;width:auto;border:0;" />
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px 28px 28px;background-color:#09090B;color:#FFFFFF;">
              <div style="display:inline-block;padding:5px 12px;background-color:#27272A;border:1px solid #3F3F46;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:1.2px;color:#F4F4F5;text-transform:uppercase;">
                Saved In Your Bag
              </div>
              <h1 style="margin:16px 0 8px 0;font-size:24px;line-height:1.25;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">
                Still thinking it over, ${escapeHtml(firstName)}?
              </h1>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#A1A1AA;">
                Your Vengase pieces are still waiting for you. Popular streetwear sizes move fast — complete your checkout whenever you're ready.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 12px 28px;background-color:#FFFFFF;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#71717A;text-transform:uppercase;margin-bottom:8px;">
                Your Selected Items
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                ${itemRowsHtml}
              </table>
            </td>
          </tr>
          ${Number(subtotal) > 0 ? `
          <tr>
            <td style="padding:4px 28px 20px 28px;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#FAFAFA;border:1px solid #E4E4E7;border-radius:12px;">
                <tr>
                  <td style="padding:14px 18px;font-size:13px;font-weight:700;color:#52525B;">Cart Subtotal</td>
                  <td align="right" style="padding:14px 18px;font-size:17px;font-weight:800;color:#09090B;">LKR ${formatDisplayCurrency(subtotal)}</td>
                </tr>
              </table>
            </td>
          </tr>
          ` : ''}
          <tr>
            <td align="center" style="padding:8px 28px 32px 28px;background-color:#FFFFFF;">
              <a href="${escapeHtml(targetUrl)}" target="_blank" style="display:inline-block;padding:15px 34px;background-color:#09090B;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;border-radius:999px;">
                Complete Your Order &rarr;
              </a>
              <p style="margin:14px 0 0 0;font-size:12px;color:#71717A;">
                Free islandwide delivery on orders over LKR 10,000 &middot; Pay with OnePay, Payzy, Mintpay or COD
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:22px 28px;background-color:#09090B;color:#A1A1AA;">
              <p style="margin:0 0 8px 0;font-size:12px;color:#D4D4D8;">
                Need sizing help? Reply directly to this email or message us at
                <a href="mailto:wevengase@gmail.com" style="color:#FFFFFF;font-weight:600;text-decoration:underline;">wevengase@gmail.com</a>
              </p>
              ${customerEmail ? `<p style="margin:0 0 10px 0;font-size:11px;color:#71717A;">Sent to ${escapeHtml(customerEmail)}.</p>` : ''}
              <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;color:#52525B;text-transform:uppercase;">
                &copy; ${year} VENGASE &middot; SRI LANKA
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

const buildReviewRequestTemplate = ({
  customerName = 'there',
  customerEmail = '',
  orderId = '',
  items = [],
  promoCode = ''
}, config = {}) => {
  const websiteLink = String(config.websiteLink || process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/$/, '');
  const logoUrl = config.logoUrl || `${websiteLink}/images/logo.png`;
  const firstName = String(customerName || 'there').trim().split(/\s+/)[0] || 'there';
  const year = new Date().getFullYear();
  const safePromo = String(promoCode || '').trim().toUpperCase().slice(0, 40);

  const reviewableItems = (Array.isArray(items) ? items : []).filter((item) => item && (item.productId || item.id));
  const primaryProductId = reviewableItems[0] ? encodeURIComponent(String(reviewableItems[0].productId || reviewableItems[0].id)) : '';
  const primaryReviewUrl = primaryProductId
    ? `${websiteLink}/product/${primaryProductId}#reviews-heading`
    : `${websiteLink}/men`;

  const itemsHtml = reviewableItems.map((item) => {
    const pid = encodeURIComponent(String(item.productId || item.id));
    const itemReviewUrl = `${websiteLink}/product/${pid}#reviews-heading`;
    const imgUrl = resolveAbsoluteImageUrl(pickItemImage(item), config);
    const name = escapeHtml(item.name || 'Vengase Piece');
    const variantMeta = [cleanVariantValue(item.size) ? `Size: ${escapeHtml(cleanVariantValue(item.size))}` : '', cleanVariantValue(item.color || item.selectedColor) ? escapeHtml(cleanVariantValue(item.color || item.selectedColor)) : '']
      .filter(Boolean)
      .join(' &middot; ');

    return `
      <tr>
        <td style="padding:14px 0;border-bottom:1px solid #F4F4F5;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td width="68" valign="middle" style="padding-right:14px;">
                <a href="${escapeHtml(itemReviewUrl)}" target="_blank" style="text-decoration:none;display:block;">
                  <img src="${escapeHtml(imgUrl)}" alt="${name}" width="64" height="76" style="display:block;width:64px;height:76px;object-fit:cover;border-radius:10px;border:1px solid #E4E4E7;background-color:#F4F4F5;" />
                </a>
              </td>
              <td valign="middle" style="padding-right:10px;">
                <div style="font-size:14px;font-weight:700;color:#09090B;line-height:1.35;">${name}</div>
                ${variantMeta ? `<div style="margin-top:4px;font-size:12px;color:#71717A;">${variantMeta}</div>` : ''}
                <div style="margin-top:6px;font-size:13px;letter-spacing:2px;color:#09090B;">&#9733;&#9733;&#9733;&#9733;&#9733;</div>
              </td>
              <td align="right" valign="middle" style="white-space:nowrap;">
                <a href="${escapeHtml(itemReviewUrl)}" target="_blank" style="display:inline-block;padding:9px 16px;background-color:#09090B;color:#FFFFFF;text-decoration:none;font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;border-radius:999px;">
                  Rate &rarr;
                </a>
              </td>
            </tr>
          </table>
        </td>
      </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>How Did Your Vengase Order Fit? | VENGASE</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#18181B;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    Tell us how your Vengase pieces fit — takes 30 seconds and helps other streetwear fans pick their size.
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F4F5;border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#FFFFFF;border:1px solid #E4E4E7;border-radius:16px;overflow:hidden;border-collapse:separate;">
          <tr>
            <td align="center" style="padding:22px 28px;background-color:#FFFFFF;border-bottom:1px solid #F4F4F5;">
              <a href="${escapeHtml(websiteLink)}" target="_blank" style="text-decoration:none;display:inline-block;">
                <img src="${escapeHtml(logoUrl)}" alt="VENGASE" height="28" style="display:block;height:28px;width:auto;border:0;" />
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px 28px 28px;background-color:#09090B;color:#FFFFFF;">
              <div style="display:inline-block;padding:5px 12px;background-color:#27272A;border:1px solid #3F3F46;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:1.2px;color:#F4F4F5;text-transform:uppercase;">
                Verified Buyer Feedback${orderId ? ` &middot; #${escapeHtml(orderId)}` : ''}
              </div>
              <h1 style="margin:16px 0 8px 0;font-size:24px;line-height:1.25;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">
                How did your Vengase pieces fit, ${escapeHtml(firstName)}?
              </h1>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#A1A1AA;">
                Thank you for rocking VENGASE. Leave a quick star rating and let other shoppers know how the fabric and fit felt — it takes less than 30 seconds.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px 10px 28px;background-color:#FFFFFF;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.4px;color:#71717A;text-transform:uppercase;margin-bottom:6px;">
                Your Pieces
              </div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                ${itemsHtml}
              </table>
            </td>
          </tr>
          ${safePromo ? `
          <tr>
            <td style="padding:12px 28px 8px 28px;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;background-color:#FAFAFA;border:1px dashed #A1A1AA;border-radius:12px;">
                <tr>
                  <td align="center" style="padding:14px 18px;">
                    <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;color:#71717A;text-transform:uppercase;">Thank-You Gift For Your Next Drop</div>
                    <div style="margin-top:4px;font-size:18px;font-weight:900;letter-spacing:2px;color:#09090B;">${escapeHtml(safePromo)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ` : ''}
          <tr>
            <td align="center" style="padding:18px 28px 30px 28px;background-color:#FFFFFF;">
              <a href="${escapeHtml(primaryReviewUrl)}" target="_blank" style="display:inline-block;padding:15px 34px;background-color:#09090B;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;border-radius:999px;">
                Write Your Review &rarr;
              </a>
              <p style="margin:14px 0 0 0;font-size:12px;color:#71717A;">
                Sign in with this email on Vengase to automatically receive your <strong style="color:#18181B;">Verified Buyer</strong> badge.
              </p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:22px 28px;background-color:#09090B;color:#A1A1AA;">
              <p style="margin:0 0 8px 0;font-size:12px;color:#D4D4D8;">
                Need an exchange or sizing help? Reply to this email or reach us at
                <a href="mailto:wevengase@gmail.com" style="color:#FFFFFF;font-weight:600;text-decoration:underline;">wevengase@gmail.com</a>
              </p>
              ${customerEmail ? `<p style="margin:0 0 10px 0;font-size:11px;color:#71717A;">Sent to ${escapeHtml(customerEmail)}.</p>` : ''}
              <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;color:#52525B;text-transform:uppercase;">
                &copy; ${year} VENGASE &middot; SRI LANKA
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

module.exports = {
  formatCurrency,
  formatDisplayCurrency,
  cleanVariantValue,
  pickItemImage,
  resolveAbsoluteImageUrl,
  formatPaymentMethodLabel,
  formatOrderDate,
  buildCustomerOrderTemplate,
  buildAdminOrderTemplate,
  buildAbandonedCartTemplate,
  buildReviewRequestTemplate
};
