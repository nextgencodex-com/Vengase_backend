process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_key';
process.env.WEBSITE_LINK = 'https://vengase.com';
process.env.FROM_EMAIL = 'Vengase <orders@vengase.com>';
process.env.ADMIN_EMAIL = 'wevengase@gmail.com';

const request = require('supertest');

const mockResendSend = jest.fn();
const mockVerifyIdToken = jest.fn();
const mockAbandonedStore = new Map();
const mockOrdersStore = new Map();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: (...args) => mockResendSend(...args) }
  }))
}));

jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getAuth: () => ({
    verifyIdToken: (...args) => mockVerifyIdToken(...args),
    getUser: jest.fn()
  }),
  getFirestore: () => ({
    collection: (name) => {
      if (name === 'abandoned_carts') {
        return {
          doc: (id) => ({
            id,
            get: async () => ({
              exists: mockAbandonedStore.has(id),
              data: () => (mockAbandonedStore.has(id) ? { ...mockAbandonedStore.get(id) } : undefined)
            }),
            set: async (data) => mockAbandonedStore.set(id, { ...(mockAbandonedStore.get(id) || {}), ...data }),
            update: async (patch) => mockAbandonedStore.set(id, { ...(mockAbandonedStore.get(id) || {}), ...patch })
          }),
          where: (field, _op, value) => ({
            get: async () => {
              const docs = [];
              for (const [id, data] of mockAbandonedStore.entries()) {
                if (data[field] === value) {
                  docs.push({
                    id,
                    ref: {
                      update: async (patch) => mockAbandonedStore.set(id, { ...mockAbandonedStore.get(id), ...patch })
                    },
                    data: () => ({ ...data })
                  });
                }
              }
              return { docs };
            }
          })
        };
      }
      if (name === 'orders') {
        return {
          where: (field, _op, value) => ({
            get: async () => {
              const docs = [];
              for (const [id, data] of mockOrdersStore.entries()) {
                if (data[field] === value) {
                  docs.push({
                    id,
                    ref: {
                      update: async (patch) => mockOrdersStore.set(id, { ...mockOrdersStore.get(id), ...patch })
                    },
                    data: () => ({ ...data })
                  });
                }
              }
              return { docs };
            }
          })
        };
      }
      return {
        doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }),
        where: () => ({ get: async () => ({ docs: [] }) })
      };
    }
  })
}));

jest.mock('../src/models/Review', () => {
  const actual = jest.requireActual('../src/models/Review');
  return {
    Review: actual.Review,
    FIT_OPTIONS: actual.FIT_OPTIONS,
    findByProductId: jest.fn(),
    findByUserAndProduct: jest.fn(),
    findById: jest.fn(),
    hasVerifiedPurchase: jest.fn(),
    create: jest.fn(),
    delete: jest.fn()
  };
});

const Review = require('../src/models/Review');
const { createApp } = require('../src/app');
const { processAbandonedCarts, saveCartCheckpoint } = require('../src/services/abandonedCartService');
const { buildAbandonedCartTemplate } = require('../src/utils/emailTemplates');

describe('Conversion Features: Product Reviews (#7) & Abandoned Cart Recovery (#10)', () => {
  const app = createApp();

  beforeEach(() => {
    jest.clearAllMocks();
    mockAbandonedStore.clear();
    mockOrdersStore.clear();
    mockResendSend.mockResolvedValue({ data: { id: 'resend-rec-1' }, error: null });
    mockVerifyIdToken.mockResolvedValue({ uid: 'user-1', email: 'buyer@example.com', name: 'Kasun' });
  });

  test('Review.summarize computes average rating, rating breakdown, and fit distribution', () => {
    const summary = Review.Review.summarize([
      { rating: 5, fit: 'true_to_size' },
      { rating: 4, fit: 'true_to_size' },
      { rating: 5, fit: 'runs_large' }
    ]);
    expect(summary.totalReviews).toBe(3);
    expect(summary.averageRating).toBe(4.7);
    expect(summary.ratingBreakdown[5]).toBe(2);
    expect(summary.ratingBreakdown[4]).toBe(1);
    expect(summary.fitBreakdown).toEqual({ runs_small: 0, true_to_size: 2, runs_large: 1 });
  });

  test('GET /api/v1/reviews/product/:id returns public reviews without userId and summary', async () => {
    Review.findByProductId.mockResolvedValue([
      { id: 'rev-1', productId: '1001', userId: 'secret-uid', authorName: 'Kasun', rating: 5, fit: 'true_to_size', comment: 'Great fit!', verifiedPurchase: true }
    ]);

    const res = await request(app).get('/api/v1/reviews/product/1001');
    expect(res.status).toBe(200);
    expect(res.body.summary.averageRating).toBe(5);
    expect(res.body.reviews[0].authorName).toBe('Kasun');
    expect(res.body.reviews[0].userId).toBeUndefined();
  });

  test('POST /api/v1/reviews/product/:id requires auth, tags verified buyers, and blocks duplicates', async () => {
    const unauth = await request(app)
      .post('/api/v1/reviews/product/1001')
      .send({ rating: 5, fit: 'true_to_size', comment: 'Awesome polo shirt!' });
    expect(unauth.status).toBe(401);

    Review.findByUserAndProduct.mockResolvedValueOnce(null);
    Review.hasVerifiedPurchase.mockResolvedValueOnce(true);
    Review.create.mockResolvedValueOnce({
      id: 'rev-new',
      productId: '1001',
      userId: 'user-1',
      authorName: 'Kasun',
      rating: 5,
      fit: 'true_to_size',
      comment: 'Awesome polo shirt!',
      verifiedPurchase: true
    });
    Review.findByProductId.mockResolvedValueOnce([
      { id: 'rev-new', rating: 5, fit: 'true_to_size', verifiedPurchase: true }
    ]);

    const created = await request(app)
      .post('/api/v1/reviews/product/1001')
      .set('Authorization', 'Bearer valid-token')
      .send({ rating: 5, fit: 'true_to_size', comment: 'Awesome polo shirt!' });

    expect(created.status).toBe(201);
    expect(created.body.review.verifiedPurchase).toBe(true);
    expect(created.body.review.userId).toBeUndefined();

    // Second submission by same user -> 409 Conflict
    Review.findByUserAndProduct.mockResolvedValueOnce({ id: 'rev-new' });
    const dup = await request(app)
      .post('/api/v1/reviews/product/1001')
      .set('Authorization', 'Bearer valid-token')
      .send({ rating: 4, fit: 'true_to_size', comment: 'Trying duplicate review' });
    expect(dup.status).toBe(409);
  });

  test('processAbandonedCarts sends 1 recovery email after 2h delay and skips users who already completed an order', async () => {
    const now = Date.now();
    const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000);
    const thirtyMinsAgo = new Date(now - 30 * 60 * 1000);

    // 1. Abandoned 3h ago -> SHOULD receive email
    await saveCartCheckpoint({
      email: 'abandoned@example.com',
      userName: 'Nimal Perera',
      subtotalAmount: 6500,
      items: [{ productId: 1, name: 'Heaven Tee', price: 6500, quantity: 1, size: 'L', img: '/uploads/tee.jpg' }]
    });
    for (const [id, data] of mockAbandonedStore.entries()) {
      if (data.email === 'abandoned@example.com') {
        mockAbandonedStore.set(id, { ...data, updatedAt: threeHoursAgo });
      }
    }

    // 2. Only 30 mins old -> SHOULD NOT receive yet
    await saveCartCheckpoint({
      email: 'recent@example.com',
      userName: 'Recent Buyer',
      subtotalAmount: 3500,
      items: [{ productId: 2, name: 'Polo', price: 3500, quantity: 1 }]
    });
    for (const [id, data] of mockAbandonedStore.entries()) {
      if (data.email === 'recent@example.com') {
        mockAbandonedStore.set(id, { ...data, updatedAt: thirtyMinsAgo });
      }
    }

    // 3. Abandoned 3h ago BUT completed a paid order 1h ago -> MUST BE SKIPPED!
    await saveCartCheckpoint({
      email: 'bought@example.com',
      userName: 'Paid Buyer',
      subtotalAmount: 5000,
      items: [{ productId: 3, name: 'Hoodie', price: 5000, quantity: 1 }]
    });
    for (const [id, data] of mockAbandonedStore.entries()) {
      if (data.email === 'bought@example.com') {
        mockAbandonedStore.set(id, { ...data, updatedAt: threeHoursAgo });
      }
    }
    mockOrdersStore.set('ORD-PAID-1', {
      orderId: 'ORD-PAID-1',
      userEmail: 'bought@example.com',
      paymentStatus: 'paid',
      paymentMethod: 'onepay',
      createdAt: new Date(now - 60 * 60 * 1000)
    });

    const summary = await processAbandonedCarts(now);
    expect(summary.sent).toBe(1);
    expect(summary.skippedCompleted).toBe(1);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
    expect(mockResendSend.mock.calls[0][0]).toMatchObject({
      to: 'abandoned@example.com',
      replyTo: 'wevengase@gmail.com'
    });
    expect(mockResendSend.mock.calls[0][0].html).toContain('https://api.vengase.com/uploads/tee.jpg');

    // Second sweep -> already marked sent -> 0 additional emails
    const secondRun = await processAbandonedCarts(now + 60000);
    expect(secondRun.sent).toBe(0);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
  });

  test('buildAbandonedCartTemplate escapes XSS and renders CTA link', () => {
    const html = buildAbandonedCartTemplate({
      customerName: '<script>x</script>',
      customerEmail: 'test@example.com',
      subtotal: 4000,
      items: [{ name: '<b>Tee</b>', price: 4000, quantity: 1, img: '/images/prod1.png' }]
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('Complete Your Order');
    expect(html).toContain('https://vengase.com/checkout');
  });
});
