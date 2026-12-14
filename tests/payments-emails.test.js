process.env.NODE_ENV = 'test';
process.env.PAYZY_SECRET_KEY = 'test-payzy-secret';
process.env.PAYZY_SHOP_ID = 'test-shop';
process.env.MINTPAY_MERCHANT_ID = 'test-mint-merchant';
process.env.MINTPAY_API_TOKEN = 'test-mint-token';
process.env.ONEPAY_APP_ID = 'APP123';
process.env.ONEPAY_HASH_SALT = 'SALT123';
process.env.ONEPAY_APP_TOKEN = 'TOKEN123';
process.env.FRONTEND_URL = 'https://vengase.com';
process.env.RESEND_API_KEY = 're_test_key';

const mockResendSend = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockResendSend }
  }))
}));

jest.mock('@emailjs/nodejs', () => ({
  send: jest.fn().mockResolvedValue({ status: 200 })
}));

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({
  post: mockAxiosPost,
  get: mockAxiosGet
}));

const mockDb = {
  collection: jest.fn()
};
jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getFirestore: () => mockDb,
  getAuth: () => ({ verifyIdToken: jest.fn(), getUser: jest.fn() })
}));

const Order = require('../src/models/Order');
const paymentController = require('../src/controllers/paymentController');
const { sendOrderConfirmationEmails } = require('../src/utils/emailService');
const { sendContactEmail } = require('../src/controllers/contactController');

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('BE-4: Payments (Payzy, Mintpay, OnePay) & Email Templates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // B-06: Payzy & Mintpay payability guards, no client-amount fallback, fail-closed paymentMeta
  describe('B-06: Payzy & Mintpay checkout guards and fail-closed metadata persistence', () => {
    test('Payzy rejects already-paid order with 409', async () => {
      const spy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-PAID',
        paymentMethod: 'payzy',
        paymentStatus: 'paid',
        orderStatus: 'confirmed',
        totalAmount: 5000
      });
      const res = makeRes();
      await paymentController.generatePayzyPayload({ body: { orderId: 'ORD-PAID', amount: 5000 } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(409);
      expect(mockAxiosPost).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    test('Mintpay rejects cancelled order with 409 and refuses client amount fallback when orderTotal is 0', async () => {
      const spy = jest.spyOn(Order, 'findById')
        .mockResolvedValueOnce({
          orderId: 'ORD-CANCEL',
          paymentMethod: 'mintpay',
          paymentStatus: 'pending',
          orderStatus: 'cancelled',
          totalAmount: 5000
        })
        .mockResolvedValueOnce({
          orderId: 'ORD-ZERO',
          paymentMethod: 'mintpay',
          paymentStatus: 'pending',
          orderStatus: 'pending',
          totalAmount: 0
        });

      const res1 = makeRes();
      await paymentController.generateMintpayPayload({ body: { orderId: 'ORD-CANCEL', amount: 5000 }, headers: {}, socket: {} }, res1, jest.fn());
      expect(res1.status).toHaveBeenCalledWith(409);

      const res2 = makeRes();
      await paymentController.generateMintpayPayload({ body: { orderId: 'ORD-ZERO', amount: 100 }, headers: {}, socket: {} }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(400);
      expect(mockAxiosPost).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    test('Payzy fails closed (500, no URL returned) if persisting paymentMeta to Firestore fails', async () => {
      const spy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-META-FAIL',
        paymentMethod: 'payzy',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        totalAmount: 4500
      });
      mockDb.collection.mockReturnValue({
        doc: () => ({
          get: jest.fn().mockResolvedValue({ exists: true }),
          update: jest.fn().mockRejectedValue(new Error('Firestore write failed'))
        })
      });
      mockAxiosPost.mockResolvedValue({ data: { url: 'https://payzy.lk/pay/123' } });

      const res = makeRes();
      await paymentController.generatePayzyPayload({ body: { orderId: 'ORD-META-FAIL' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      spy.mockRestore();
    });

    test('Mintpay fails closed (500, no URL returned) if persisting paymentMeta to Firestore fails', async () => {
      const spy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-MINT-FAIL',
        paymentMethod: 'mintpay',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        totalAmount: 4500,
        items: [{ productId: 1, name: 'Tee', price: 4500, quantity: 1 }]
      });
      mockAxiosPost.mockResolvedValue({
        data: { data: { id: 'PUR-1', checkout_link: 'https://app.mintpay.lk/checkout/1' } }
      });
      mockDb.collection.mockReturnValue({
        doc: () => ({
          get: jest.fn().mockResolvedValue({ exists: true }),
          update: jest.fn().mockRejectedValue(new Error('Firestore write failed'))
        })
      });

      const res = makeRes();
      await paymentController.generateMintpayPayload({
        body: { orderId: 'ORD-MINT-FAIL' },
        headers: { 'x-forwarded-for': '203.0.113.10' },
        socket: {}
      }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      spy.mockRestore();
    });
  });

  // B-07: Multi-attempt OnePay transaction IDs survive retries
  test('B-07: OnePay callback resolves earlier transaction ID TX-1 even after a retry stored TX-2', async () => {
    const orderWithTwoAttempts = {
      orderId: 'ORD-RETRY',
      paymentMethod: 'onepay',
      paymentStatus: 'pending',
      totalAmount: 3500,
      paymentMeta: {
        onepay_transaction_id: 'TX-2',
        onepay_transaction_ids: ['TX-1', 'TX-2']
      }
    };

    mockDb.collection.mockReturnValue({
      where: jest.fn((field, op, value) => ({
        limit: () => ({
          get: jest.fn().mockResolvedValue(
            field === 'paymentMeta.onepay_transaction_ids' && op === 'array-contains' && value === 'TX-1'
              ? { empty: false, docs: [{ data: () => orderWithTwoAttempts }] }
              : { empty: true, docs: [] }
          )
        })
      }))
    });

    mockAxiosPost.mockResolvedValue({
      data: {
        data: { status: true, ipg_transaction_id: 'TX-1', currency: 'LKR', amount: 3500 }
      }
    });
    const confirmSpy = jest.spyOn(Order, 'confirmOnepayPayment').mockResolvedValue({});
    const findSpy = jest.spyOn(Order, 'findById').mockResolvedValue({
      ...orderWithTwoAttempts,
      confirmationEmailSent: true
    });

    const res = makeRes();
    await paymentController.onepayCallback({ body: { transaction_id: 'TX-1' }, query: {} }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(confirmSpy).toHaveBeenCalledWith('ORD-RETRY', 'TX-1');
    confirmSpy.mockRestore();
    findSpy.mockRestore();
  });

  // B-15: Mintpay IPv6 extraction & OnePay empty-string fallback
  describe('B-15: IPv6 extraction and empty-string customer fallbacks', () => {
    test('Mintpay preserves native IPv6 address instead of stripping to "8888"', async () => {
      const spy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-IPV6',
        paymentMethod: 'mintpay',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        totalAmount: 2500,
        items: [{ productId: 1, name: 'Cap', price: 2500, quantity: 1 }]
      });
      mockAxiosPost.mockResolvedValue({
        data: { data: { id: 'PUR-IPV6', checkout_link: 'https://app.mintpay.lk/checkout/ipv6' } }
      });
      mockDb.collection.mockReturnValue({
        doc: () => ({
          get: jest.fn().mockResolvedValue({ exists: true }),
          update: jest.fn().mockResolvedValue(true)
        })
      });

      const res = makeRes();
      await paymentController.generateMintpayPayload({
        body: { orderId: 'ORD-IPV6' },
        headers: { 'x-forwarded-for': '2001:4860:4860::8888' },
        socket: {}
      }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockAxiosPost.mock.calls[0][1].ip).toBe('2001:4860:4860::8888');
      spy.mockRestore();
    });

    test('OnePay falls back to "Customer" when customerDetails.firstName is whitespace string', async () => {
      const spy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-EMPTY-NAME',
        paymentMethod: 'onepay',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        totalAmount: 2500,
        userEmail: 'buyer@example.com',
        phone: '+94771234567'
      });
      mockAxiosPost.mockResolvedValue({
        data: { data: { gateway: { redirect_url: 'https://onepay.lk/pay' }, ipg_transaction_id: 'TX-9' } }
      });
      mockDb.collection.mockReturnValue({
        doc: () => ({
          get: jest.fn().mockResolvedValue({ exists: true }),
          update: jest.fn().mockResolvedValue(true)
        })
      });

      const res = makeRes();
      await paymentController.generateOnepayPayload({
        body: { orderId: 'ORD-EMPTY-NAME', customerDetails: { firstName: '   ', lastName: '  ' } }
      }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockAxiosPost.mock.calls[0][1].customer_first_name).toBe('Customer');
      expect(mockAxiosPost.mock.calls[0][1].customer_last_name).toBe('Customer');
      spy.mockRestore();
    });
  });

  // B-14: Email HTML escaping, absolute image URLs, null delivery fee, and promo discount row
  test('B-14: sendOrderConfirmationEmails escapes HTML in admin email, resolves absolute image URLs, handles null shippingAmount, and displays promo discount', async () => {
    const findSpy = jest.spyOn(Order, 'findById').mockResolvedValue({
      orderId: 'ORD-EMAIL-1',
      userEmail: 'buyer@example.com',
      userName: '<script>alert(1)</script>Alice',
      phone: '+94771234567',
      items: [{ name: '<img src=x onerror=alert(1)>Tee', price: 2000, quantity: 1, img: '/uploads/tee.jpg' }],
      subtotalAmount: 2000,
      shippingAmount: null,
      discountAmount: 200,
      promoCode: 'SAVE200',
      totalAmount: 2199,
      shippingAddress: { address: '<b>Main</b>', city: 'Colombo', postalCode: '00100', country: 'Sri Lanka' },
      paymentMethod: 'cod'
    });
    mockResendSend.mockResolvedValue({ data: { id: 'msg-1' }, error: null });
    mockDb.collection.mockReturnValue({
      doc: () => ({
        get: jest.fn().mockResolvedValue({ exists: true }),
        update: jest.fn().mockResolvedValue(true)
      })
    });

    await sendOrderConfirmationEmails('ORD-EMAIL-1', { force: true });

    const sentPayloads = mockResendSend.mock.calls.map((c) => c[0]);
    const customerMail = sentPayloads.find((m) => m.to === 'buyer@example.com');
    const adminMail = sentPayloads.find((m) => m.to !== 'buyer@example.com');

    expect(adminMail.html).not.toContain('<script>alert(1)</script>');
    expect(adminMail.html).not.toContain('<img src=x onerror=alert(1)>');
    expect(adminMail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;Alice');

    expect(customerMail.html).toMatch(/https?:\/\/[^"]+\/uploads\/tee\.jpg/);
    expect(customerMail.html).toContain('200.00');
    expect(customerMail.html).toContain('399.00');
    findSpy.mockRestore();
  });

  // B-17: Contact form uses Resend v6 camelCase replyTo
  test('B-17: sendContactEmail passes replyTo (camelCase) to Resend v6 SDK', async () => {
    mockDb.collection.mockReturnValue({
      add: jest.fn().mockResolvedValue({ id: 'msg-doc-1' })
    });
    mockResendSend.mockResolvedValue({ data: { id: 'resend-1' }, error: null });

    const res = makeRes();
    await sendContactEmail({
      body: {
        name: 'Kasun',
        email: 'kasun@example.com',
        subject: 'Order Inquiry',
        message: 'Hello, I have a question about my recent order.'
      }
    }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockResendSend).toHaveBeenCalledWith(expect.objectContaining({
      replyTo: 'kasun@example.com'
    }));
  });
});
