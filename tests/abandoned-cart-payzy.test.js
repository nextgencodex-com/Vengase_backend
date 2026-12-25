jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../src/utils/mailer', () => ({
  ...jest.requireActual('../src/utils/mailer'),
  getResendApiKey: () => 'test-key',
  sendResendEmail: jest.fn(async () => ({ result: { data: { id: 'MSG' } } }))
}));
const mockData = { orders: [], abandoned_carts: [] };
const mockCollection = (name) => {
  const filters = [];
  const query = {
    where: (field, op, value) => { filters.push([field, value]); return query; },
    get: async () => ({
      docs: mockData[name]
        .filter((row) => filters.every(([field, value]) => row[field] === value))
        .map((row) => ({ id: row.orderId || row.email, data: () => row, ref: { update: async (patch) => Object.assign(row, patch) } }))
    })
  };
  return query;
};
jest.mock('../config/firebase', () => ({ getFirestore: () => ({ collection: (name) => mockCollection(name) }) }));
const { sendResendEmail } = require('../src/utils/mailer');
const { processAbandonedCarts } = require('../src/services/abandonedCartService');

const NOW = Date.parse('2026-12-25T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000);
const order = (data) => ({ orderId: 'ORD', userEmail: 'a@b.lk', paymentStatus: 'pending', totalAmount: 1000, items: [{ name: 'Tee', price: 1000 }], createdAt: hoursAgo(3), ...data });
const cart = () => ({ email: 'a@b.lk', recoveryEmailSent: false, items: [{ name: 'Tee', price: 1000 }], updatedAt: hoursAgo(3) });

beforeEach(() => { jest.clearAllMocks(); mockData.orders = []; mockData.abandoned_carts = []; });

test('no reminder for a pending Payzy order, including through its saved cart', async () => {
  mockData.orders = [order({ paymentMethod: 'payzy' })];
  mockData.abandoned_carts = [cart()];
  await processAbandonedCarts(NOW);
  expect(sendResendEmail).not.toHaveBeenCalled();
});

test('no reminder for an older OnePay attempt when the customer then used Payzy', async () => {
  mockData.orders = [order({ paymentMethod: 'onepay' }), order({ orderId: 'ORD-2', paymentMethod: 'payzy', createdAt: hoursAgo(2.5) })];
  await processAbandonedCarts(NOW);
  expect(sendResendEmail).not.toHaveBeenCalled();
});

test.each(['onepay', 'mintpay', 'card'])('%s reminders still go out', async (paymentMethod) => {
  mockData.orders = [order({ paymentMethod })];
  await processAbandonedCarts(NOW);
  expect(sendResendEmail).toHaveBeenCalledTimes(1);
});

test('a saved cart without any order still gets a reminder', async () => {
  mockData.abandoned_carts = [cart()];
  await processAbandonedCarts(NOW);
  expect(sendResendEmail).toHaveBeenCalledTimes(1);
});

test('a Payzy payment that clearly failed does not block the saved-cart reminder', async () => {
  mockData.orders = [order({ paymentMethod: 'payzy', paymentStatus: 'failed' })];
  mockData.abandoned_carts = [cart()];
  await processAbandonedCarts(NOW);
  expect(sendResendEmail).toHaveBeenCalledTimes(1);
});
