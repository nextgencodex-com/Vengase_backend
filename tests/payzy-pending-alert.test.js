jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../src/utils/mailer', () => ({
  ...jest.requireActual('../src/utils/mailer'),
  getResendApiKey: () => 'test-key',
  sendResendEmail: jest.fn()
}));
const mockDocs = [];
const mockQuery = { where: jest.fn(() => mockQuery), get: jest.fn(async () => ({ docs: mockDocs })) };
jest.mock('../config/firebase', () => ({ getFirestore: () => ({ collection: () => mockQuery }) }));
const { sendResendEmail } = require('../src/utils/mailer');
const { alertPendingPayzyOrders } = require('../src/services/payzyPendingAlertService');

const NOW = Date.parse('2026-12-25T12:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60 * 1000);
const doc = (id, data = {}) => ({
  id,
  ref: { update: jest.fn() },
  data: () => ({ orderId: id, totalAmount: 1000, createdAt: minutesAgo(60), paymentMeta: { x_order_id: id }, ...data })
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDocs.length = 0;
  sendResendEmail.mockResolvedValue({ result: { data: { id: 'MSG' } } });
});

test('sends one email covering only the due orders, then flags them without changing payment status', async () => {
  const due = doc('DUE', { userName: '<b>Buyer</b>' });
  mockDocs.push(
    due,
    doc('TOO-NEW', { createdAt: minutesAgo(5) }),
    doc('TOO-OLD', { createdAt: minutesAgo(5 * 24 * 60) }),
    doc('ALREADY-SENT', { payzyAlertSentAt: minutesAgo(10) }),
    doc('CANCELLED', { orderStatus: 'cancelled' }),
    doc('NO-CHECKOUT', { paymentMeta: null })
  );
  expect(await alertPendingPayzyOrders(NOW)).toEqual({ alerted: 1 });
  expect(sendResendEmail).toHaveBeenCalledTimes(1);
  const { html } = sendResendEmail.mock.calls[0][0];
  expect(html).toContain('DUE');
  expect(html).not.toMatch(/TOO-NEW|TOO-OLD|ALREADY-SENT|CANCELLED|NO-CHECKOUT|<b>Buyer/);
  expect(due.ref.update).toHaveBeenCalledWith({ payzyAlertSentAt: new Date(NOW) });
  expect(mockQuery.where).toHaveBeenCalledWith('paymentStatus', '==', 'pending');
});

test('sends nothing when no order is due', async () => {
  expect(await alertPendingPayzyOrders(NOW)).toEqual({ alerted: 0 });
  expect(sendResendEmail).not.toHaveBeenCalled();
});

test('a rejected email leaves the order unflagged so the next run retries', async () => {
  const due = doc('DUE');
  mockDocs.push(due);
  sendResendEmail.mockResolvedValueOnce({ result: { error: { message: 'down' } } });
  expect(await alertPendingPayzyOrders(NOW)).toMatchObject({ failed: true });
  expect(due.ref.update).not.toHaveBeenCalled();
});
