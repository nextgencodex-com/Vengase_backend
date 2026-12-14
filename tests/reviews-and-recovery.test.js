process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 're_test_key';
process.env.WEBSITE_LINK = 'https://vengase.com';
process.env.FROM_EMAIL = 'Vengase <orders@vengase.com>';
process.env.ADMIN_EMAIL = 'wevengase@gmail.com';

const request = require('supertest');

const mockResendSend = jest.fn();
const mockVerifyIdToken = jest.fn();
const mockGetUser = jest.fn();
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
    getUser: (...args) => mockGetUser(...args)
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
        const toSnapshotDoc = (id, data) => ({
          id,
          ref: {
            update: async (patch) => mockOrdersStore.set(id, { ...mockOrdersStore.get(id), ...patch })
          },
          data: () => ({ ...data })
        });
        return {
          get: async () => {
            const docs = Array.from(mockOrdersStore.entries()).map(([id, data]) => toSnapshotDoc(id, data));
            return { docs, forEach: (cb) => docs.forEach(cb) };
          },
          where: (field, _op, value) => ({
            get: async () => {
              const docs = [];
              for (const [id, data] of mockOrdersStore.entries()) {
                if (data[field] === value) {
                  docs.push(toSnapshotDoc(id, data));
                }
              }
              return { docs, forEach: (cb) => docs.forEach(cb) };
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
    findAll: jest.fn(),
    findByProductId: jest.fn(),
    findByUserAndProduct: jest.fn(),
    findById: jest.fn(),
    hasVerifiedPurchase: jest.fn(),
    getStorefrontSettings: jest.fn(),
    updateStorefrontSettings: jest.fn(),
    create: jest.fn(),
    delete: jest.fn()
  };
});

const Review = require('../src/models/Review');
const { createApp } = require('../src/app');
const { processAbandonedCarts, saveCartCheckpoint } = require('../src/services/abandonedCartService');
const { runReviewRequestCampaign } = require('../src/services/reviewRequestService');
const { buildAbandonedCartTemplate, buildReviewRequestTemplate } = require('../src/utils/emailTemplates');

describe('Conversion Features: Product Reviews (#7) & Abandoned Cart Recovery (#10)', () => {
  const app = createApp();

  beforeEach(() => {
    jest.clearAllMocks();
    mockAbandonedStore.clear();
    mockOrdersStore.clear();
    mockResendSend.mockResolvedValue({ data: { id: 'resend-rec-1' }, error: null });
    mockVerifyIdToken.mockResolvedValue({ uid: 'user-1', email: 'buyer@example.com', name: 'Kasun' });
    mockGetUser.mockResolvedValue({ uid: 'user-1', customClaims: {} });
    Review.getStorefrontSettings.mockResolvedValue({ showOnStorefront: false });
    Review.updateStorefrontSettings.mockImplementation(async ({ showOnStorefront }) => ({ showOnStorefront }));
    Review.findAll.mockResolvedValue([]);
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

  test('GET /api/v1/reviews/product/:id returns public reviews without userId/authorEmail and includes showOnStorefront', async () => {
    Review.findByProductId.mockResolvedValue([
      { id: 'rev-1', productId: '1001', userId: 'secret-uid', authorEmail: 'kasun@gmail.com', authorName: 'Kasun', rating: 5, fit: 'true_to_size', comment: 'Great fit!', verifiedPurchase: true }
    ]);

    const res = await request(app).get('/api/v1/reviews/product/1001');
    expect(res.status).toBe(200);
    expect(res.body.showOnStorefront).toBe(false);
    expect(res.body.summary.averageRating).toBe(5);
    expect(res.body.reviews[0].authorName).toBe('Kasun');
    expect(res.body.reviews[0].userId).toBeUndefined();
    expect(res.body.reviews[0].authorEmail).toBeUndefined();
  });

  test('Admin review list and storefront visibility toggle enforce RBAC', async () => {
    const nonAdminList = await request(app)
      .get('/api/v1/reviews/admin/all')
      .set('Authorization', 'Bearer user-token');
    expect(nonAdminList.status).toBe(403);

    const nonAdminToggle = await request(app)
      .patch('/api/v1/reviews/admin/settings')
      .set('Authorization', 'Bearer user-token')
      .send({ showOnStorefront: true });
    expect(nonAdminToggle.status).toBe(403);

    mockGetUser.mockResolvedValue({ uid: 'admin-1', customClaims: { admin: true } });
    mockVerifyIdToken.mockResolvedValue({ uid: 'admin-1', email: 'admin@vengase.com' });
    Review.findAll.mockResolvedValueOnce([
      { id: 'rev-1', productId: '1001', authorName: 'Kasun', authorEmail: 'kasun@gmail.com', rating: 5, fit: 'true_to_size', comment: 'Solid cotton!' }
    ]);

    const adminList = await request(app)
      .get('/api/v1/reviews/admin/all')
      .set('Authorization', 'Bearer admin-token');
    expect(adminList.status).toBe(200);
    expect(adminList.body.settings.showOnStorefront).toBe(false);
    expect(adminList.body.reviews[0].authorEmail).toBe('kasun@gmail.com');

    const toggleRes = await request(app)
      .patch('/api/v1/reviews/admin/settings')
      .set('Authorization', 'Bearer admin-token')
      .send({ showOnStorefront: true });
    expect(toggleRes.status).toBe(200);
    expect(toggleRes.body.settings.showOnStorefront).toBe(true);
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

  test('buildReviewRequestTemplate renders direct product #reviews-heading links, promo code, and escapes XSS', () => {
    const html = buildReviewRequestTemplate({
      customerName: '<b>Amila</b>',
      customerEmail: 'amila@gmail.com',
      orderId: 'ORD-777',
      promoCode: 'THANKYOU10',
      items: [{ productId: '1001', name: 'Signature Polo', size: 'L', img: '/uploads/polo.jpg' }]
    });
    expect(html).not.toContain('<b>Amila</b>');
    expect(html).toContain('https://vengase.com/product/1001#reviews-heading');
    expect(html).toContain('THANKYOU10');
    expect(html).toContain('Verified Buyer');
  });

  test('runReviewRequestCampaign previews in dryRun, skips cancelled/gift-card orders, deduplicates emails, and marks orders sent', async () => {
    const now = Date.now();
    mockOrdersStore.set('ORD-1', {
      orderId: 'ORD-1',
      userName: 'Kasun Perera',
      userEmail: 'kasun@gmail.com',
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      createdAt: new Date(now - 5 * 24 * 60 * 60 * 1000),
      items: [{ productId: '101', name: 'Heaven Tee', size: 'L', img: '/uploads/tee.jpg' }]
    });
    mockOrdersStore.set('ORD-1-OLDER', {
      orderId: 'ORD-1-OLDER',
      userName: 'Kasun Perera',
      userEmail: 'kasun@gmail.com',
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      createdAt: new Date(now - 20 * 24 * 60 * 60 * 1000),
      items: [{ productId: '102', name: 'Older Polo', size: 'M' }]
    });
    mockOrdersStore.set('ORD-CANCELLED', {
      orderId: 'ORD-CANCELLED',
      userName: 'Cancelled User',
      userEmail: 'cancelled@gmail.com',
      orderStatus: 'cancelled',
      paymentStatus: 'failed',
      createdAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
      items: [{ productId: '103', name: 'Hoodie' }]
    });
    mockOrdersStore.set('ORD-GIFT', {
      orderId: 'ORD-GIFT',
      userName: 'Gift Buyer',
      userEmail: 'gift@gmail.com',
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      createdAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
      items: [{ productId: '999', name: 'Vengase Gift Card', category: 'gift-cards', isGiftCard: true }]
    });

    // Dry run -> finds only Kasun (deduplicated to newest ORD-1), sends 0 emails
    const preview = await runReviewRequestCampaign({ dryRun: true, now, paceMs: 0 });
    expect(preview.dryRun).toBe(true);
    expect(preview.eligibleCount).toBe(1);
    expect(preview.recipients[0].orderId).toBe('ORD-1');
    expect(mockResendSend).not.toHaveBeenCalled();

    // Live send -> sends 1 email and marks ORD-1 as reviewRequestSent
    const sentRes = await runReviewRequestCampaign({ dryRun: false, promoCode: 'THANK10', now, paceMs: 0 });
    expect(sentRes.sent).toBe(1);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
    expect(mockResendSend.mock.calls[0][0].to).toBe('kasun@gmail.com');
    expect(mockResendSend.mock.calls[0][0].html).toContain('THANK10');
    expect(mockOrdersStore.get('ORD-1').reviewRequestSent).toBe(true);

    // Second run within 14 days -> skips Kasun completely (even for ORD-1-OLDER!)
    const secondRun = await runReviewRequestCampaign({ dryRun: false, now: now + 60000, paceMs: 0 });
    expect(secondRun.eligibleCount).toBe(0);
    expect(secondRun.sent).toBe(0);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
  });

  test('POST /api/v1/reviews/request-campaign enforces admin RBAC and returns dry-run summary for admins', async () => {
    const nonAdmin = await request(app)
      .post('/api/v1/reviews/request-campaign')
      .set('Authorization', 'Bearer user-token')
      .send({ dryRun: true });
    expect(nonAdmin.status).toBe(403);

    mockGetUser.mockResolvedValueOnce({ uid: 'admin-1', customClaims: { admin: true } });
    mockVerifyIdToken.mockResolvedValueOnce({ uid: 'admin-1', email: 'admin@vengase.com' });

    const adminRes = await request(app)
      .post('/api/v1/reviews/request-campaign')
      .set('Authorization', 'Bearer admin-token')
      .send({ dryRun: true, limit: 25 });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.dryRun).toBe(true);
    expect(adminRes.body.eligibleCount).toBe(0);
  });
});
