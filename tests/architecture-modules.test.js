process.env.NODE_ENV = 'test';

const express = require('express');
const Joi = require('joi');
const request = require('supertest');

jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getFirestore: jest.fn(() => ({ collection: jest.fn() })),
  getAuth: jest.fn(() => ({ verifyIdToken: jest.fn(), getUser: jest.fn() }))
}));

const { createApp, parseTrustProxy } = require('../src/app');
const {
  AppError,
  BadRequestError,
  NotFoundError,
  ConflictError
} = require('../src/utils/AppError');
const errorHandler = require('../src/middleware/errorHandler');
const validate = require('../src/middleware/validate');
const { toDate, toTimestampMs, formatIsoDate } = require('../src/utils/timestamps');
const {
  assertOrderPayable,
  appendAttemptId,
  extractClientIp
} = require('../src/services/payment/PaymentOrchestrator');
const { resolveAuthoritativeUnitPrice } = require('../src/services/OrderPlacementService');

describe('Backend Architecture Modules & Seams', () => {
  test('createApp composition root builds isolated Express app with route overrides', async () => {
    const mockRouter = express.Router();
    mockRouter.get('/ping', (_req, res) => res.json({ ok: true }));

    const app = createApp({
      disableRateLimit: true,
      routes: { products: mockRouter }
    });

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('OK');

    const overrideRes = await request(app).get('/api/v1/products/ping');
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.body).toEqual({ ok: true });
    expect(parseTrustProxy('2')).toBe(2);
  });

  test('AppError hierarchy integrates cleanly with errorHandler middleware', async () => {
    const app = express();
    app.get('/bad', (_req, _res, next) => next(new BadRequestError('Invalid field', { code: 'INVALID_FIELD' })));
    app.get('/missing', (_req, _res, next) => next(new NotFoundError('Item missing')));
    app.get('/conflict', (_req, _res, next) => next(new ConflictError('Already paid')));
    app.use(errorHandler);

    const r1 = await request(app).get('/bad');
    expect(r1.status).toBe(400);
    expect(r1.body).toMatchObject({ success: false, error: 'Invalid field', code: 'INVALID_FIELD' });

    const r2 = await request(app).get('/missing');
    expect(r2.status).toBe(404);
    expect(r2.body.error).toBe('Item missing');

    const r3 = await request(app).get('/conflict');
    expect(r3.status).toBe(409);
    expect(r3.body.error).toBe('Already paid');
    expect(new AppError('test', 418).isOperational).toBe(true);
  });

  test('validate(schema) middleware validates, coerces defaults, and blocks invalid payloads', async () => {
    const schema = Joi.object({
      name: Joi.string().required(),
      country: Joi.string().default('Sri Lanka')
    });
    const app = express();
    app.use(express.json());
    app.post('/echo', validate(schema), (req, res) => res.json({ body: req.body }));

    const ok = await request(app).post('/echo').send({ name: 'Kasun' });
    expect(ok.status).toBe(200);
    expect(ok.body.body).toEqual({ name: 'Kasun', country: 'Sri Lanka' });

    const bad = await request(app).post('/echo').send({});
    expect(bad.status).toBe(400);
    expect(bad.body.success).toBe(false);
  });

  test('timestamps utility handles Firestore {_seconds}, {seconds}, toDate(), Date, ISO, and invalid values', () => {
    expect(toDate({ _seconds: 1700000000 }).toISOString()).toBe('2023-11-14T22:13:20.000Z');
    expect(toDate({ seconds: 1700000000 }).toISOString()).toBe('2023-11-14T22:13:20.000Z');
    expect(toDate({ toDate: () => new Date('2026-01-01T00:00:00Z') }).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(toTimestampMs('not-a-date')).toBe(0);
    expect(formatIsoDate('not-a-date', 'N/A')).toBe('N/A');
  });

  test('PaymentOrchestrator enforces payability guards, multi-attempt IDs, and IPv6-safe client IP', () => {
    expect(() => assertOrderPayable(null)).toThrow(NotFoundError);
    expect(() => assertOrderPayable({ paymentStatus: 'paid', totalAmount: 1000 })).toThrow(ConflictError);
    expect(() => assertOrderPayable({ paymentStatus: 'pending', orderStatus: 'cancelled', totalAmount: 1000 })).toThrow(ConflictError);
    expect(() => assertOrderPayable({ paymentStatus: 'pending', paymentMethod: 'payzy', totalAmount: 1000 }, { expectedMethod: 'mintpay' })).toThrow(BadRequestError);
    expect(assertOrderPayable({ paymentStatus: 'pending', paymentMethod: 'onepay', totalAmount: 2500 }, { expectedMethod: 'onepay', requireMethodMatch: true })).toBe(2500);

    expect(appendAttemptId(['TX-1'], 'TX-1', 'TX-2')).toEqual(['TX-1', 'TX-2']);
    expect(appendAttemptId(undefined, 'TX-1', 'TX-2')).toEqual(['TX-1', 'TX-2']);
    expect(extractClientIp({ headers: { 'x-forwarded-for': '::ffff:203.94.1.2, 10.0.0.1' } })).toBe('203.94.1.2');
    expect(extractClientIp({ headers: {}, socket: { remoteAddress: '2001:db8::1' } })).toBe('2001:db8::1');
  });

  test('OrderPlacementService resolves authoritative discounted unit price accurately', () => {
    expect(resolveAuthoritativeUnitPrice({ price: 4000, discountPrice: 3200 })).toBe(3200);
    expect(resolveAuthoritativeUnitPrice({ price: 4000, discountPercentage: 25 })).toBe(3000);
    expect(resolveAuthoritativeUnitPrice({ price: 4000 })).toBe(4000);
  });
});
