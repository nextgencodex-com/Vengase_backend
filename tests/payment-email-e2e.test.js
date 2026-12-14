process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = 'https://vengase.com';
process.env.WEBSITE_LINK = 'https://vengase.com';
process.env.ONEPAY_APP_ID = 'ONEPAY_APP';
process.env.ONEPAY_HASH_SALT = 'ONEPAY_SALT';
process.env.ONEPAY_APP_TOKEN = 'ONEPAY_TOKEN';
process.env.PAYZY_SECRET_KEY = 'PAYZY_SECRET';
process.env.PAYZY_SHOP_ID = '9999';
process.env.PAYZY_TEST_MODE = 'off';
process.env.MINTPAY_MERCHANT_ID = 'MINT_MERCHANT';
process.env.MINTPAY_API_TOKEN = 'MINT_TOKEN';
process.env.RESEND_API_KEY = 're_e2e_key';
process.env.FROM_EMAIL = 'Vengase <orders@vengase.com>';
process.env.ADMIN_EMAIL = 'wevengase@gmail.com';
process.env.EMAILJS_SERVICE_ID = 'svc_e2e';
process.env.EMAILJS_TEMPLATE_ID = 'tpl_e2e';
process.env.EMAILJS_PUBLIC_KEY = 'pub_e2e';
process.env.EMAILJS_PRIVATE_KEY = 'priv_e2e';

const crypto = require('crypto');

// In-memory Firestore store so full create -> redirect -> callback -> markPaid -> email flow runs end-to-end
const mockOrdersStore = new Map();
const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
const mockEmailJsSend = jest.fn();
const mockResendSend = jest.fn();

jest.mock('axios', () => ({
  post: (...args) => mockAxiosPost(...args),
  get: (...args) => mockAxiosGet(...args)
}));

jest.mock('@emailjs/nodejs', () => ({
  send: (...args) => mockEmailJsSend(...args)
}));

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: (...args) => mockResendSend(...args) }
  }))
}));

const mockMakeDocRef = (id) => ({
  id,
  get: async () => ({
    exists: mockOrdersStore.has(id),
    id,
    data: () => (mockOrdersStore.has(id) ? { ...mockOrdersStore.get(id) } : undefined)
  }),
  set: async (data) => {
    mockOrdersStore.set(id, { ...data });
  },
  update: async (patch) => {
    if (!mockOrdersStore.has(id)) throw new Error('Order not found');
    mockOrdersStore.set(id, { ...mockOrdersStore.get(id), ...patch });
  }
});

const mockGetNestedValue = (obj, fieldPath) => fieldPath.split('.').reduce((acc, k) => (acc ? acc[k] : undefined), obj);

const mockMakeOrdersCollection = () => ({
  doc: (id) => mockMakeDocRef(id),
  where: (field, op, value) => ({
    limit: () => ({
      get: async () => {
        const docs = [];
        for (const [id, data] of mockOrdersStore.entries()) {
          const val = mockGetNestedValue(data, field);
          const match = op === 'array-contains'
            ? Array.isArray(val) && val.includes(value)
            : val === value;
          if (match) {
            docs.push({ id, ref: mockMakeDocRef(id), data: () => ({ ...data }) });
            break;
          }
        }
        return { empty: docs.length === 0, docs };
      }
    })
  })
});

jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getFirestore: () => ({
    collection: (name) => {
      if (name === 'orders') return mockMakeOrdersCollection();
      return {
        doc: () => ({
          get: async () => ({ exists: false }),
          set: async () => {}
        })
      };
    },
    runTransaction: async (fn) => {
      const tx = {
        get: async (ref) => ref.get(),
        update: (ref, patch) => {
          const cur = mockOrdersStore.get(ref.id) || {};
          mockOrdersStore.set(ref.id, { ...cur, ...patch });
        },
        set: () => {}
      };
      return fn(tx);
    }
  }),
  getAuth: () => ({ verifyIdToken: jest.fn(), getUser: jest.fn() })
}));

const paymentController = require('../src/controllers/paymentController');

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('End-to-End Payment Gateways (OnePay, Payzy, Mintpay) -> Paid Status -> Dual Email (EmailJS + Resend)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOrdersStore.clear();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockEmailJsSend.mockResolvedValue({ status: 200, text: 'OK' });
    mockResendSend.mockResolvedValue({ data: { id: 'resend-msg-1' }, error: null });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('OnePay full flow: checkout redirect -> paid verification -> Firestore paid+confirmed -> Customer (EmailJS) & Admin (Resend) emails', async () => {
    mockOrdersStore.set('ORD-ONEPAY-1', {
      orderId: 'ORD-ONEPAY-1',
      userEmail: 'buyer@example.com',
      userName: 'Kasun Perera',
      phone: '+94771234567',
      paymentMethod: 'onepay',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: [{ productId: 1, name: 'Polo Black', price: 3655, quantity: 1, img: '/uploads/polo.jpg' }],
      subtotalAmount: 3655,
      shippingAmount: 399,
      discountAmount: 500,
      promoCode: 'SAVE500',
      totalAmount: 3554,
      shippingAddress: { address: '12 Galle Rd', city: 'Colombo', postalCode: '00300', country: 'Sri Lanka' }
    });

    // 1. Checkout link generation
    mockAxiosPost.mockResolvedValueOnce({
      status: 200,
      data: {
        status: 1000,
        data: {
          ipg_transaction_id: 'OP-TX-100',
          gateway: { redirect_url: 'https://checkout.onepay.lk/pay/OP-TX-100' }
        }
      }
    });

    const genRes = makeRes();
    await paymentController.generateOnepayPayload(
      { body: { orderId: 'ORD-ONEPAY-1', customerDetails: { firstName: 'Kasun', lastName: 'Perera' } } },
      genRes
    );
    expect(genRes.status).toHaveBeenCalledWith(200);
    expect(genRes.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      url: 'https://checkout.onepay.lk/pay/OP-TX-100',
      transaction_id: 'OP-TX-100'
    }));
    // Verify redirect URL sent to OnePay points to storefront HTTPS return handler
    expect(mockAxiosPost.mock.calls[0][1].transaction_redirect_url)
      .toBe('https://vengase.com/checkout?payment=onepay-callback&order_id=ORD-ONEPAY-1');

    // 2. Callback / verification against OnePay Transaction Status API
    mockAxiosPost.mockResolvedValueOnce({
      status: 200,
      data: {
        status: 1000,
        data: {
          status: true,
          ipg_transaction_id: 'OP-TX-100',
          amount: 3554,
          currency: 'LKR'
        }
      }
    });

    const cbRes = makeRes();
    await paymentController.onepayCallback({ body: { transaction_id: 'OP-TX-100', status: 1 }, query: {} }, cbRes);
    expect(cbRes.status).toHaveBeenCalledWith(200);
    expect(cbRes.json).toHaveBeenCalledWith({ success: true, payment_status: 'paid' });

    // 3. Firestore order updated to paid + confirmed + email flags set
    const updatedOrder = mockOrdersStore.get('ORD-ONEPAY-1');
    expect(updatedOrder.paymentStatus).toBe('paid');
    expect(updatedOrder.orderStatus).toBe('confirmed');
    expect(updatedOrder.customerConfirmationEmailSent).toBe(true);
    expect(updatedOrder.adminConfirmationEmailSent).toBe(true);
    expect(updatedOrder.confirmationEmailSent).toBe(true);

    // 4. Customer & Admin both emailed via Resend primary (modern HTML with promo discount & product photo + replyTo)
    expect(mockEmailJsSend).not.toHaveBeenCalled();
    expect(mockResendSend).toHaveBeenCalledTimes(2);
    expect(mockResendSend.mock.calls[0][0]).toMatchObject({
      to: 'buyer@example.com',
      replyTo: 'wevengase@gmail.com',
      subject: 'Order Confirmed - #ORD-ONEPAY-1 | Vengase'
    });
    expect(mockResendSend.mock.calls[0][0].html).toContain('SAVE500');
    expect(mockResendSend.mock.calls[0][0].html).toContain('https://api.vengase.com/uploads/polo.jpg');
    expect(mockResendSend.mock.calls[1][0]).toMatchObject({
      to: 'wevengase@gmail.com',
      replyTo: 'buyer@example.com',
      subject: 'New Order Received - #ORD-ONEPAY-1'
    });
    expect(mockResendSend.mock.calls[1][0].html).toContain('https://api.vengase.com/uploads/polo.jpg');
  });

  test('Payzy full flow: checkout redirect -> HMAC-verified return -> Firestore paid+confirmed -> Customer & Admin emails (with Resend fallback if EmailJS fails)', async () => {
    mockOrdersStore.set('ORD-PAYZY-1', {
      orderId: 'ORD-PAYZY-1',
      userEmail: 'payzy.buyer@example.com',
      userName: 'Amila Silva',
      phone: '+94771112222',
      paymentMethod: 'payzy',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: [{ productId: 2, name: 'Hoodie', price: 6000, quantity: 1 }],
      subtotalAmount: 6000,
      shippingAmount: 399,
      discountAmount: 0,
      totalAmount: 6399,
      shippingAddress: { address: '45 Kandy Rd', city: 'Kandy', postalCode: '20000', country: 'Sri Lanka' }
    });

    mockAxiosPost.mockResolvedValueOnce({
      data: { url: 'https://payzy.lk/checkout/session-99' }
    });

    const genRes = makeRes();
    await paymentController.generatePayzyPayload(
      {
        body: {
          orderId: 'ORD-PAYZY-1',
          customerDetails: {
            firstName: 'Amila',
            lastName: 'Silva',
            email: 'payzy.buyer@example.com',
            contact: '+94771112222',
            address: '45 Kandy Rd',
            city: 'Kandy',
            postalCode: '20000',
            country: 'Sri Lanka'
          }
        }
      },
      genRes
    );
    expect(genRes.status).toHaveBeenCalledWith(200);
    expect(genRes.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      url: 'https://payzy.lk/checkout/session-99'
    }));

    // Build genuine Payzy signed callback matching saved paymentMeta
    const savedMeta = mockOrdersStore.get('ORD-PAYZY-1').paymentMeta;
    expect(savedMeta.x_response_url).toBe('https://vengase.com/?payment=payzy-callback');

    const fields = 'x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version'.split(',');
    const signedFields = ['response_code', ...fields, 'signed_field_names'].join(',');
    const message = [
      'response_code=00',
      ...fields.map((f) => `${f}=${savedMeta[f]}`),
      `signed_field_names=${signedFields}`
    ].join(',');
    const validSignature = crypto.createHmac('sha256', 'PAYZY_SECRET').update(message).digest('base64');

    // Simulate Resend failure for customer -> customer email MUST automatically fall back to EmailJS!
    mockResendSend.mockImplementationOnce(async () => ({
      data: null,
      error: { message: 'Resend temporary failure' }
    }));

    const verifyRes = makeRes();
    await paymentController.verifyPayzyPayment(
      { body: { x_order_id: 'ORD-PAYZY-1', response_code: '00', signature: validSignature }, query: {} },
      verifyRes
    );
    expect(verifyRes.status).toHaveBeenCalledWith(200);
    expect(verifyRes.json).toHaveBeenCalledWith({ success: true, payment_status: 'paid' });

    const updatedOrder = mockOrdersStore.get('ORD-PAYZY-1');
    expect(updatedOrder.paymentStatus).toBe('paid');
    expect(updatedOrder.orderStatus).toBe('confirmed');
    expect(updatedOrder.customerConfirmationEmailSent).toBe(true);
    expect(updatedOrder.adminConfirmationEmailSent).toBe(true);
    expect(updatedOrder.confirmationEmailSent).toBe(true);
    // EmailJS automatically picked up customer fallback with enriched cost params; Resend sent admin primary
    expect(mockEmailJsSend).toHaveBeenCalledTimes(1);
    expect(mockEmailJsSend.mock.calls[0][2]).toMatchObject({
      to_email: 'payzy.buyer@example.com',
      order_id: 'ORD-PAYZY-1',
      cost: expect.objectContaining({
        shipping: '399.00',
        discount: '0.00',
        promo_code: '',
        total: '6399.00'
      })
    });
    expect(mockResendSend).toHaveBeenCalledTimes(2);
    expect(mockResendSend.mock.calls[1][0].to).toBe('wevengase@gmail.com');
  });

  test('Mintpay full flow with multi-attempt retry (P-01): paying earlier attempt PUR-1 settles order as paid & emails both customer and admin', async () => {
    mockOrdersStore.set('ORD-MINT-1', {
      orderId: 'ORD-MINT-1',
      userEmail: 'mint.buyer@example.com',
      userName: 'Nimal Jay',
      phone: '0779998888',
      paymentMethod: 'mintpay',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: [{ productId: 3, name: 'Cap', price: 2500, quantity: 1 }],
      subtotalAmount: 2500,
      shippingAmount: 399,
      discountAmount: 0,
      totalAmount: 2899,
      shippingAddress: { address: '8 Main St', city: 'Galle', postalCode: '80000', country: 'Sri Lanka' }
    });

    // Attempt 1 -> PUR-1
    mockAxiosPost.mockResolvedValueOnce({
      data: { data: { id: 'PUR-1', checkout_link: 'https://app.mintpay.lk/checkout/PUR-1' } }
    });
    const res1 = makeRes();
    await paymentController.generateMintpayPayload(
      { body: { orderId: 'ORD-MINT-1' }, headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      res1
    );
    expect(res1.status).toHaveBeenCalledWith(200);

    // Attempt 2 -> PUR-2 (overwrites latest mintpay_purchase_id, keeps PUR-1 in mintpay_purchase_ids)
    mockAxiosPost.mockResolvedValueOnce({
      data: { data: { id: 'PUR-2', checkout_link: 'https://app.mintpay.lk/checkout/PUR-2' } }
    });
    const res2 = makeRes();
    await paymentController.generateMintpayPayload(
      { body: { orderId: 'ORD-MINT-1' }, headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      res2
    );
    expect(res2.status).toHaveBeenCalledWith(200);
    expect(mockOrdersStore.get('ORD-MINT-1').paymentMeta.mintpay_purchase_ids).toEqual(['PUR-1', 'PUR-2']);

    // Customer actually completed Attempt 1 (PUR-1)! PUR-2 is still Rejected/unpaid, PUR-1 is Approved.
    mockAxiosGet.mockImplementation(async (_url, opts) => {
      const pid = opts?.params?.purchase_id;
      if (pid === 'PUR-1') {
        return { status: 200, data: { data: { status: 'Approved', total_price: '2899.0000' } } };
      }
      return { status: 200, data: { data: { status: 'Rejected', total_price: '2899.0000' } } };
    });

    const verifyRes = makeRes();
    await paymentController.verifyMintpayPayment(
      { body: { order_id: 'ORD-MINT-1', purchase_id: 'PUR-1' }, query: {} },
      verifyRes
    );
    expect(verifyRes.status).toHaveBeenCalledWith(200);
    expect(verifyRes.json).toHaveBeenCalledWith({ success: true, payment_status: 'paid' });

    const updatedOrder = mockOrdersStore.get('ORD-MINT-1');
    expect(updatedOrder.paymentStatus).toBe('paid');
    expect(updatedOrder.orderStatus).toBe('confirmed');
    expect(updatedOrder.confirmationEmailSent).toBe(true);
    expect(mockResendSend).toHaveBeenCalledTimes(2);
    expect(mockResendSend.mock.calls.map((c) => c[0].to)).toEqual([
      'mint.buyer@example.com',
      'wevengase@gmail.com'
    ]);
  });

  test('Payzy propagates emails_pending when both EmailJS and Resend fail (P-04)', async () => {
    const paymentMeta = {
      x_test_mode: 'off',
      x_shopid: '9999',
      x_amount: '4000.00',
      x_order_id: 'ORD-PAYZY-PEND',
      x_response_url: 'https://vengase.com/?payment=payzy-callback',
      x_first_name: 'Kasun',
      x_last_name: 'Silva',
      x_company: 'Vengase',
      x_address: '10 Main St',
      x_country: 'Sri Lanka',
      x_state: 'Western',
      x_city: 'Colombo',
      x_zip: '00300',
      x_phone: '+94770001111',
      x_email: 'kasun@example.com',
      x_ship_to_first_name: 'Kasun',
      x_ship_to_last_name: 'Silva',
      x_ship_to_company: 'Vengase',
      x_ship_to_address: '10 Main St',
      x_ship_to_country: 'Sri Lanka',
      x_ship_to_state: 'Western',
      x_ship_to_city: 'Colombo',
      x_ship_to_zip: '00300',
      x_freight: '0.00',
      x_platform: 'custom',
      x_version: '1.0'
    };
    mockOrdersStore.set('ORD-PAYZY-PEND', {
      orderId: 'ORD-PAYZY-PEND',
      userEmail: 'kasun@example.com',
      userName: 'Kasun Silva',
      paymentMethod: 'payzy',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: [{ productId: 4, name: 'Tee', price: 4000, quantity: 1 }],
      totalAmount: 4000,
      paymentMeta
    });

    const fields = 'x_test_mode,x_shopid,x_amount,x_order_id,x_response_url,x_first_name,x_last_name,x_company,x_address,x_country,x_state,x_city,x_zip,x_phone,x_email,x_ship_to_first_name,x_ship_to_last_name,x_ship_to_company,x_ship_to_address,x_ship_to_country,x_ship_to_state,x_ship_to_city,x_ship_to_zip,x_freight,x_platform,x_version'.split(',');
    const signedFields = ['response_code', ...fields, 'signed_field_names'].join(',');
    const message = [
      'response_code=00',
      ...fields.map((f) => `${f}=${paymentMeta[f]}`),
      `signed_field_names=${signedFields}`
    ].join(',');
    const validSignature = crypto.createHmac('sha256', 'PAYZY_SECRET').update(message).digest('base64');

    mockEmailJsSend.mockRejectedValue(new Error('EmailJS down'));
    mockResendSend.mockResolvedValue({ data: null, error: { message: 'Resend outage' } });

    const verifyRes = makeRes();
    await paymentController.verifyPayzyPayment(
      { body: { x_order_id: 'ORD-PAYZY-PEND', response_code: '00', signature: validSignature }, query: {} },
      verifyRes
    );
    expect(verifyRes.status).toHaveBeenCalledWith(200);
    expect(verifyRes.json).toHaveBeenCalledWith({
      success: true,
      payment_status: 'paid',
      emails_pending: true
    });
    expect(mockOrdersStore.get('ORD-PAYZY-PEND').paymentStatus).toBe('paid');
  });

  test('OnePay multi-attempt browser return without transaction_id settles when earlier stored attempt OP-1 is paid', async () => {
    mockOrdersStore.set('ORD-ONEPAY-RETRY', {
      orderId: 'ORD-ONEPAY-RETRY',
      userEmail: 'retry@example.com',
      userName: 'Saman Fernando',
      phone: '+94775556666',
      paymentMethod: 'onepay',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: [{ productId: 5, name: 'Jacket', price: 8000, quantity: 1 }],
      totalAmount: 8000,
      paymentMeta: {
        onepay_transaction_id: 'OP-TX-2',
        onepay_transaction_ids: ['OP-TX-1', 'OP-TX-2']
      }
    });

    mockAxiosPost.mockImplementation(async (_url, body) => {
      if (body.onepay_transaction_id === 'OP-TX-1') {
        return {
          status: 200,
          data: { status: 1000, data: { status: true, ipg_transaction_id: 'OP-TX-1', amount: 8000, currency: 'LKR' } }
        };
      }
      return {
        status: 200,
        data: { status: 1000, data: { status: false, ipg_transaction_id: 'OP-TX-2', amount: 8000, currency: 'LKR' } }
      };
    });

    const verifyRes = makeRes();
    await paymentController.verifyOnepayPayment(
      { body: { order_id: 'ORD-ONEPAY-RETRY' }, query: {} },
      verifyRes
    );
    expect(verifyRes.status).toHaveBeenCalledWith(200);
    expect(verifyRes.json).toHaveBeenCalledWith({ success: true, payment_status: 'paid' });
    expect(mockOrdersStore.get('ORD-ONEPAY-RETRY').paymentStatus).toBe('paid');
    expect(mockOrdersStore.get('ORD-ONEPAY-RETRY').orderStatus).toBe('confirmed');
    expect(mockResendSend).toHaveBeenCalledTimes(2);
    expect(mockResendSend.mock.calls.map((c) => c[0].to)).toEqual([
      'retry@example.com',
      'wevengase@gmail.com'
    ]);
  });
});
