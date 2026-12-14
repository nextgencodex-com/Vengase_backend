process.env.NODE_ENV = 'test';

const request = require('supertest');
const multer = require('multer');
const Joi = require('joi');
const errorHandler = require('../src/middleware/errorHandler');

describe('BE-1: Startup, Config, ErrorHandler, Rate-Limiters & Upload Middleware', () => {
  // B-01: Resend eager instantiation crash when RESEND_API_KEY is unset
  test('B-01: contactController and emailService load safely when RESEND_API_KEY is unset', () => {
    const prevKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    try {
      jest.isolateModules(() => {
        expect(() => require('../src/utils/emailService')).not.toThrow();
        expect(() => require('../src/controllers/contactController')).not.toThrow();
      });
    } finally {
      if (prevKey !== undefined) process.env.RESEND_API_KEY = prevKey;
    }
  });

  // B-02: TRUST_PROXY string env var crash on startup
  test('B-02: server.js boots cleanly when TRUST_PROXY env var is "1", "true", or "false"', () => {
    const prevTrust = process.env.TRUST_PROXY;
    const prevKey = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 're_test_dummy';

    for (const val of ['1', 'true', 'false']) {
      process.env.TRUST_PROXY = val;
      jest.isolateModules(() => {
        jest.doMock('../config/firebase', () => ({
          initializeFirebase: jest.fn(),
          getAuth: () => ({ verifyIdToken: jest.fn(), getUser: jest.fn() }),
          getFirestore: () => ({ collection: jest.fn() })
        }));
        expect(() => require('../server')).not.toThrow();
      });
    }

    if (prevTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust;
    if (prevKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevKey;
  });

  // B-16: errorHandler handles MulterError, Joi ValidationError, CORS rejection, and Firestore NOT_FOUND
  describe('B-16: errorHandler HTTP status mapping', () => {
    const mockReq = { originalUrl: '/api/v1/test', method: 'POST', ip: '127.0.0.1' };
    const createRes = () => {
      const res = { statusCode: 200 };
      res.status = jest.fn((code) => {
        res.statusCode = code;
        return res;
      });
      res.json = jest.fn(() => res);
      return res;
    };

    test('maps MulterError LIMIT_FILE_SIZE to 400 instead of 500', () => {
      const err = new multer.MulterError('LIMIT_FILE_SIZE');
      const res = createRes();
      errorHandler(err, mockReq, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    test('maps Joi ValidationError to 400 without crashing on err.errors', () => {
      const { error } = Joi.object({ name: Joi.string().required() }).validate({});
      const res = createRes();
      expect(() => errorHandler(error, mockReq, res, jest.fn())).not.toThrow();
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('maps CORS origin rejection error to 403 instead of 500', () => {
      const err = new Error('Origin https://evil.example not allowed by CORS');
      const res = createRes();
      errorHandler(err, mockReq, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('maps Firestore NOT_FOUND (code 5) to 404 instead of 500', () => {
      const err = Object.assign(new Error('5 NOT_FOUND: No document to update'), { code: 5 });
      const res = createRes();
      errorHandler(err, mockReq, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  // B-16: upload route returns 400 (not 500) on disallowed SVG upload
  test('B-16: POST /api/v1/upload/image returns 400 on image/svg+xml upload', async () => {
    let app;
    jest.isolateModules(() => {
      jest.doMock('../config/firebase', () => ({
        initializeFirebase: jest.fn(),
        getAuth: () => ({
          verifyIdToken: jest.fn().mockResolvedValue({ uid: 'admin-1', email: 'admin@vengase.com' }),
          getUser: jest.fn().mockResolvedValue({ uid: 'admin-1', customClaims: { admin: true } })
        }),
        getFirestore: () => ({ collection: jest.fn() })
      }));
      app = require('../server');
    });

    const res = await request(app)
      .post('/api/v1/upload/image')
      .set('Authorization', 'Bearer admin-token')
      .attach('image', Buffer.from('<svg onload=alert(1)></svg>'), {
        filename: 'evil.svg',
        contentType: 'image/svg+xml'
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  // B-08: checkoutLimiter must NOT rate-limit payment webhooks or admin GET /orders
  test('B-08: payment callbacks and admin GET /orders are not throttled by checkoutLimiter', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevCheckoutMax = process.env.CHECKOUT_RATE_LIMIT_MAX;
    const prevApiMax = process.env.RATE_LIMIT_MAX_REQUESTS;
    process.env.NODE_ENV = 'development';
    process.env.CHECKOUT_RATE_LIMIT_MAX = '2';
    process.env.RATE_LIMIT_MAX_REQUESTS = '100';

    let app;
    try {
      jest.isolateModules(() => {
        jest.doMock('../config/firebase', () => ({
          initializeFirebase: jest.fn(),
          getAuth: () => ({
            verifyIdToken: jest.fn().mockResolvedValue({ uid: 'admin-1', email: 'admin@vengase.com' }),
            getUser: jest.fn().mockResolvedValue({ uid: 'admin-1', customClaims: { admin: true } })
          }),
          getFirestore: () => ({
            collection: () => ({
              orderBy: () => ({
                get: jest.fn().mockResolvedValue({ forEach: jest.fn(), docs: [], empty: true })
              }),
              where: () => ({
                limit: () => ({
                  get: jest.fn().mockResolvedValue({ empty: true, docs: [] })
                })
              })
            })
          })
        }));
        jest.doMock('firebase-admin', () => ({
          auth: () => ({
            verifyIdToken: jest.fn().mockResolvedValue({ uid: 'admin-1', email: 'admin@vengase.com' }),
            getUser: jest.fn().mockResolvedValue({ uid: 'admin-1', customClaims: { admin: true } })
          })
        }));
        app = require('../server');
      });

      // 4 consecutive webhook callbacks must NOT get 429
      for (let i = 0; i < 4; i++) {
        const cbRes = await request(app)
          .post('/api/v1/payment/onepay/callback')
          .send({ transaction_id: 'TX-NONE' });
        expect(cbRes.status).not.toBe(429);
      }

      // 4 consecutive admin GET /orders requests must NOT get 429
      for (let i = 0; i < 4; i++) {
        const adminRes = await request(app)
          .get('/api/v1/orders')
          .set('Authorization', 'Bearer admin-token');
        expect(adminRes.status).not.toBe(429);
      }

      // 3rd POST /payment/generate SHOULD hit 429 (limit=2)
      await request(app).post('/api/v1/payment/generate').send({});
      await request(app).post('/api/v1/payment/generate').send({});
      const thirdGen = await request(app).post('/api/v1/payment/generate').send({});
      expect(thirdGen.status).toBe(429);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevCheckoutMax === undefined) delete process.env.CHECKOUT_RATE_LIMIT_MAX;
      else process.env.CHECKOUT_RATE_LIMIT_MAX = prevCheckoutMax;
      if (prevApiMax === undefined) delete process.env.RATE_LIMIT_MAX_REQUESTS;
      else process.env.RATE_LIMIT_MAX_REQUESTS = prevApiMax;
    }
  });
});
