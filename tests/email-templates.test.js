const {
  resolveAbsoluteImageUrl,
  pickItemImage,
  formatPaymentMethodLabel,
  buildCustomerOrderTemplate,
  buildAdminOrderTemplate
} = require('../src/utils/emailTemplates');

describe('Modern Vengase Customer & Admin Email Templates', () => {
  const config = {
    websiteLink: 'https://vengase.com',
    apiPublicUrl: 'https://api.vengase.com',
    defaultLogoUrl: 'https://vengase.com/images/logo.png',
    logoUrl: 'https://vengase.com/images/logo.png'
  };

  const sampleOrder = {
    orderId: 'ORD-2026-8842',
    customerName: 'Kasun Perera',
    customerEmail: 'kasun@example.com',
    phone: '+94771234567',
    shippingAddress: '12 Galle Rd, Colombo 03, 00300, Sri Lanka',
    notes: 'Leave at reception desk',
    paymentMethod: 'onepay',
    paymentStatus: 'paid',
    orderDate: new Date('2026-12-14T11:00:00Z'),
    items: [
      {
        name: 'Signature Polo T-Shirt (Black)',
        size: 'L',
        color: 'Black',
        quantity: 2,
        price: 3655,
        img: '/uploads/products/polo black.jpg'
      },
      {
        name: 'Oversized Essential Tee',
        size: 'M',
        color: 'N/A',
        quantity: 1,
        price: 2900,
        imagePath: '/images/prod1.png'
      }
    ],
    subtotal: 10210,
    discountAmount: 500,
    promoCode: 'VENGASE500',
    deliveryFee: 399,
    total: 10109
  };

  test('resolveAbsoluteImageUrl handles uploads, storefront images, spaces, and N/A fallback', () => {
    expect(resolveAbsoluteImageUrl('/uploads/products/polo black.jpg', config))
      .toBe('https://api.vengase.com/uploads/products/polo%20black.jpg');
    expect(resolveAbsoluteImageUrl('/images/prod1.png', config))
      .toBe('https://vengase.com/images/prod1.png');
    expect(resolveAbsoluteImageUrl('N/A', config))
      .toBe('https://vengase.com/images/logo.png');
    expect(resolveAbsoluteImageUrl('', config))
      .toBe('https://vengase.com/images/logo.png');
    expect(pickItemImage({ img: 'N/A', imagePath: '/images/prod1.png' }))
      .toBe('/images/prod1.png');
    expect(pickItemImage({ images: ['/uploads/first.webp'] }))
      .toBe('/uploads/first.webp');
  });

  test('formatPaymentMethodLabel returns readable gateway labels', () => {
    expect(formatPaymentMethodLabel('onepay')).toBe('OnePay');
    expect(formatPaymentMethodLabel('payzy')).toBe('Payzy (Installments)');
    expect(formatPaymentMethodLabel('mintpay')).toBe('Mintpay (Installments)');
    expect(formatPaymentMethodLabel('cod')).toBe('Cash on Delivery');
  });

  test('buildAdminOrderTemplate includes product photos, size/color/qty badges, PAID badge, clickable contact links, and notes', () => {
    const html = buildAdminOrderTemplate(sampleOrder, config);

    expect(html).toContain('Admin Order Alert');
    expect(html).toContain('PAID');
    expect(html).toContain('OnePay');
    expect(html).toContain('#ORD-2026-8842');
    expect(html).toContain('https://api.vengase.com/uploads/products/polo%20black.jpg');
    expect(html).toContain('https://vengase.com/images/prod1.png');
    expect(html).toContain('Size: L');
    expect(html).toContain('Color: Black');
    expect(html).toContain('Qty: 2');
    expect(html).toContain('VENGASE500');
    expect(html).toContain('- LKR 500.00');
    expect(html).toContain('LKR 10,109.00');
    expect(html).toContain('href="tel:+94771234567"');
    expect(html).toContain('href="mailto:kasun@example.com"');
    expect(html).toContain('Leave at reception desk');
    expect(html).toContain('https://vengase.com/admin/orders');
    // N/A color should NOT render a badge
    expect(html).not.toContain('Color: N/A');
  });

  test('buildAdminOrderTemplate shows COD collect badge for Cash on Delivery orders', () => {
    const html = buildAdminOrderTemplate(
      { ...sampleOrder, paymentMethod: 'cod', paymentStatus: 'pending' },
      config
    );
    expect(html).toContain('COD · COLLECT ON DELIVERY');
    expect(html).toContain('Cash on Delivery');
  });

  test('buildCustomerOrderTemplate renders modern layout with product photos, first-name greeting, discount, and shipping summary', () => {
    const html = buildCustomerOrderTemplate(sampleOrder, config);

    expect(html).toContain('Order Confirmed');
    expect(html).toContain('Thank you for your order, Kasun!');
    expect(html).toContain('https://vengase.com/images/logo.png');
    expect(html).toContain('https://api.vengase.com/uploads/products/polo%20black.jpg');
    expect(html).toContain('https://vengase.com/images/prod1.png');
    expect(html).toContain('Size: L');
    expect(html).toContain('Color: Black');
    expect(html).toContain('Discount (VENGASE500)');
    expect(html).toContain('LKR 10,109.00');
    expect(html).toContain('12 Galle Rd, Colombo 03, 00300, Sri Lanka');
  });

  test('templates escape untrusted HTML/XSS in customer name, item name, and notes', () => {
    const xssOrder = {
      ...sampleOrder,
      customerName: '<script>alert(1)</script>',
      notes: '<img src=x onerror=alert(2)>',
      items: [{ name: '<b>Polo</b>', price: 1000, quantity: 1, img: 'N/A' }]
    };

    const customerHtml = buildCustomerOrderTemplate(xssOrder, config);
    const adminHtml = buildAdminOrderTemplate(xssOrder, config);

    expect(customerHtml).not.toContain('<script>');
    expect(customerHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(customerHtml).not.toContain('<b>Polo</b>');
    expect(adminHtml).not.toContain('<img src=x onerror=alert(2)>');
    expect(adminHtml).toContain('&lt;img src=x onerror=alert(2)&gt;');
  });
});
