process.env.NODE_ENV = 'test';

const mockGetUser = jest.fn();
const mockSetCustomUserClaims = jest.fn();
const mockListUsers = jest.fn();
const mockCreateUser = jest.fn();
const mockFirestore = {
  collection: jest.fn(),
  runTransaction: jest.fn()
};

jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getAuth: () => ({
    getUser: mockGetUser,
    setCustomUserClaims: mockSetCustomUserClaims,
    listUsers: mockListUsers,
    createUser: mockCreateUser,
    verifyIdToken: jest.fn()
  }),
  getFirestore: () => mockFirestore
}));

const Order = require('../src/models/Order');
const Product = require('../src/models/Product');
const PromoCode = require('../src/models/PromoCode');
const User = require('../src/models/User');
const Admin = require('../src/models/Admin');
const orderController = require('../src/controllers/orderController');
const authController = require('../src/controllers/authController');
const adminController = require('../src/controllers/adminController');
const { validateOrder } = require('../src/validators/orderValidator');

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('BE-3: Orders, Stock, Promo Rollback, Ownership, Auth & Admin Sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // B-03: Per-size stock check & decrement on order creation
  describe('B-03: Per-size stock check and decrement', () => {
    test('rejects order when requested size has 0 stock or insufficient stock', async () => {
      const findSpy = jest.spyOn(Product, 'findById').mockResolvedValue({
        id: 1001,
        name: 'Signature Polo',
        price: 4300,
        status: 'instock',
        stock: { S: 0, M: 2 }
      });
      const createSpy = jest.spyOn(Order, 'create');

      const res = makeRes();
      await orderController.createOrder({
        body: {
          userEmail: 'buyer@example.com',
          userName: 'Buyer',
          phone: '+94771234567',
          items: [{ productId: 1001, name: 'Signature Polo', price: 4300, quantity: 1, size: 'S' }],
          totalAmount: 4699,
          shippingAddress: { address: '123 St', city: 'Colombo', postalCode: '00100' },
          paymentMethod: 'onepay'
        }
      }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(createSpy).not.toHaveBeenCalled();

      findSpy.mockRestore();
      createSpy.mockRestore();
    });

    test('decrements product size stock when order succeeds', async () => {
      const findSpy = jest.spyOn(Product, 'findById').mockResolvedValue({
        id: 1001,
        name: 'Signature Polo',
        price: 4300,
        status: 'instock',
        stock: { S: 0, M: 5 }
      });
      const updateStockSpy = jest.spyOn(Product, 'updateStock').mockResolvedValue({});
      const createSpy = jest.spyOn(Order, 'create').mockResolvedValue({ id: 'ORD-1', orderId: 'ORD-1' });

      const res = makeRes();
      await orderController.createOrder({
        body: {
          userEmail: 'buyer@example.com',
          userName: 'Buyer',
          phone: '+94771234567',
          items: [{ productId: 1001, name: 'Signature Polo', price: 4300, quantity: 2, size: 'M' }],
          totalAmount: 8999,
          shippingAddress: { address: '123 St', city: 'Colombo', postalCode: '00100' },
          paymentMethod: 'onepay'
        }
      }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(201);
      expect(updateStockSpy).toHaveBeenCalledWith(1001, { S: 0, M: 3 });

      findSpy.mockRestore();
      updateStockSpy.mockRestore();
      createSpy.mockRestore();
    });
  });

  // B-04: Promo usage rollback when Order.create fails
  test('B-04: rolls back promo code usage if Order.create throws', async () => {
    const findSpy = jest.spyOn(Product, 'findById').mockResolvedValue({
      id: 1001,
      name: 'Tee',
      price: 2000,
      status: 'instock',
      stock: { M: 5 }
    });
    const validateSpy = jest.spyOn(PromoCode, 'validateCode').mockResolvedValue({
      valid: true,
      promo: { id: 'promo-1', code: 'SAVE10' },
      discountAmount: 200,
      finalAmount: 1800
    });
    const incSpy = jest.spyOn(PromoCode, 'incrementUsage').mockResolvedValue(1);
    const decSpy = jest.spyOn(PromoCode, 'decrementUsage').mockResolvedValue(0);
    const createSpy = jest.spyOn(Order, 'create').mockRejectedValue(new Error('DB write failed'));

    const next = jest.fn();
    await orderController.createOrder({
      body: {
        userEmail: 'buyer@example.com',
        userName: 'Buyer',
        phone: '+94771234567',
        items: [{ productId: 1001, name: 'Tee', price: 2000, quantity: 1, size: 'M' }],
        promoCode: 'SAVE10',
        totalAmount: 2199,
        shippingAddress: { address: '123 St', city: 'Colombo', postalCode: '00100' },
        paymentMethod: 'onepay'
      }
    }, makeRes(), next);

    expect(incSpy).toHaveBeenCalledWith('promo-1');
    expect(decSpy).toHaveBeenCalledWith('promo-1');
    expect(next).toHaveBeenCalled();

    findSpy.mockRestore();
    validateSpy.mockRestore();
    incSpy.mockRestore();
    decSpy.mockRestore();
    createSpy.mockRestore();
  });

  // B-12 & B-13: Admin getUserOrders email isolation, guest order view, and live revoked-admin check
  describe('B-12 & B-13: Order ownership and live admin revocation', () => {
    test('admin querying getUserOrders uses req.query.email, never admin own email', async () => {
      mockGetUser.mockResolvedValue({ uid: 'admin-1', customClaims: { admin: true } });
      const findSpy = jest.spyOn(Order, 'findByUserId').mockResolvedValue([]);
      const res = makeRes();

      await orderController.getUserOrders({
        params: { userId: 'cust-123' },
        query: { email: 'cust@example.com' },
        user: { uid: 'admin-1', email: 'admin@vengase.com', admin: true }
      }, res, jest.fn());

      expect(findSpy).toHaveBeenCalledWith('cust-123', 'cust@example.com');
      findSpy.mockRestore();
    });

    test('verified user can view their own email-matched guest order via getOrderById', async () => {
      mockGetUser.mockResolvedValue({ uid: 'cust-1', customClaims: {} });
      const findSpy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-GUEST-1',
        userId: null,
        userEmail: 'Buyer@Example.com'
      });
      const res = makeRes();

      await orderController.getOrderById({
        params: { id: 'ORD-GUEST-1' },
        user: { uid: 'cust-1', email: 'buyer@example.com', email_verified: true }
      }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      findSpy.mockRestore();
    });

    test('revoked admin with stale JWT admin:true is denied on verifyAdmin and another user getOrderById', async () => {
      mockGetUser.mockResolvedValue({ uid: 'ex-admin', customClaims: { admin: false } });
      const findSpy = jest.spyOn(Order, 'findById').mockResolvedValue({
        orderId: 'ORD-OTHER',
        userId: 'victim-uid',
        userEmail: 'victim@example.com'
      });

      const verifyRes = makeRes();
      await authController.verifyAdmin({
        user: { uid: 'ex-admin', email: 'ex@vengase.com', admin: true }
      }, verifyRes, jest.fn());
      expect(verifyRes.status).toHaveBeenCalledWith(403);

      const orderRes = makeRes();
      await orderController.getOrderById({
        params: { id: 'ORD-OTHER' },
        user: { uid: 'ex-admin', email: 'ex@vengase.com', admin: true }
      }, orderRes, jest.fn());
      expect(orderRes.status).toHaveBeenCalledWith(403);

      findSpy.mockRestore();
    });
  });

  // B-16 & B-19: Order.delete uses _resolveRef and controller returns 404 on Order not found
  describe('B-16 & B-19: Order.delete legacy ID & 404 status mapping', () => {
    test('Order.delete resolves legacy auto-ID documents via _resolveRef', async () => {
      const refDelete = jest.fn().mockResolvedValue(true);
      const resolveSpy = jest.spyOn(Order, '_resolveRef').mockResolvedValue({
        ref: { delete: refDelete },
        doc: { exists: true, id: 'auto-id-123' }
      });

      await Order.delete('ORD-LEGACY-1');
      expect(resolveSpy).toHaveBeenCalledWith('ORD-LEGACY-1');
      expect(refDelete).toHaveBeenCalled();
      resolveSpy.mockRestore();
    });

    test('updateOrderStatus returns 404 (not 500) when Order not found', async () => {
      const spy = jest.spyOn(Order, 'updateOrderStatus').mockRejectedValue(new Error('Order not found'));
      const res = makeRes();
      const next = jest.fn();
      await orderController.updateOrderStatus({ params: { orderId: 'ORD-404' }, body: { status: 'confirmed' } }, res, next);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(next).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  // B-18: listAdmins avoids N+1 getUser calls and paginates; removeAdmin syncs Firestore admins
  describe('B-18: Admin listing pagination & claim/Firestore sync', () => {
    test('listAdmins paginates listUsers without calling getUser() N+1 times and recognizes isAdmin', async () => {
      mockListUsers
        .mockResolvedValueOnce({
          users: [
            { uid: 'u1', email: 'a1@vengase.com', customClaims: { admin: true }, metadata: {} },
            { uid: 'u2', email: 'cust@example.com', customClaims: {}, metadata: {} }
          ],
          pageToken: 'page-2'
        })
        .mockResolvedValueOnce({
          users: [
            { uid: 'u3', email: 'a2@vengase.com', customClaims: { isAdmin: true }, metadata: {} }
          ],
          pageToken: undefined
        });

      const res = makeRes();
      await adminController.listAdmins({}, res, jest.fn());

      expect(mockGetUser).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].data.admins.map((a) => a.uid)).toEqual(['u1', 'u3']);
    });

    test('removeAdmin clears both admin and isAdmin claims and removes Firestore admin doc', async () => {
      mockGetUser.mockResolvedValue({ uid: 'adm-1', email: 'adm@vengase.com', customClaims: { admin: true, isAdmin: true } });
      mockSetCustomUserClaims.mockResolvedValue(true);
      const deleteSpy = jest.spyOn(Admin, 'delete').mockResolvedValue(true);

      const res = makeRes();
      await adminController.removeAdmin({ body: { uid: 'adm-1' }, user: { uid: 'super-1' }, ip: '127.0.0.1' }, res, jest.fn());

      expect(mockSetCustomUserClaims).toHaveBeenCalledWith('adm-1', expect.objectContaining({ admin: false, isAdmin: false }));
      expect(deleteSpy).toHaveBeenCalledWith('adm-1');
      expect(res.status).toHaveBeenCalledWith(200);
      deleteSpy.mockRestore();
    });
  });

  // B-20: orderValidator defaults & integer qty; soft-deleted user blocked; updateProfile keeps lastName; addToCart validation
  describe('B-20: Validator & Auth edge cases', () => {
    test('validateOrder applies Joi defaults (country) and rejects fractional quantities', () => {
      const req = {
        body: {
          userEmail: 'a@b.com',
          userName: 'John Doe',
          phone: '+94771234567',
          items: [{ productId: 1, name: 'Tee', price: 1000, quantity: 1 }],
          totalAmount: 1399,
          shippingAddress: { address: '123 Main St', city: 'Colombo', postalCode: '00100' }
        }
      };
      const next = jest.fn();
      validateOrder(req, makeRes(), next);
      expect(next).toHaveBeenCalled();
      expect(req.body.shippingAddress.country).toBe('Sri Lanka');

      const badRes = makeRes();
      const badNext = jest.fn();
      validateOrder({
        body: {
          ...req.body,
          items: [{ productId: 1, name: 'Tee', price: 1000, quantity: 1.5 }]
        }
      }, badRes, badNext);
      expect(badRes.status).toHaveBeenCalledWith(400);
      expect(badNext).not.toHaveBeenCalled();
    });

    test('signInUser blocks soft-deleted (isActive: false) accounts with 403', async () => {
      const getSpy = jest.spyOn(User, 'getByUid').mockResolvedValue({
        uid: 'u-del',
        email: 'deleted@example.com',
        isActive: false
      });
      const res = makeRes();
      await authController.signInUser({ user: { uid: 'u-del', email: 'deleted@example.com' }, body: {} }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(403);
      getSpy.mockRestore();
    });

    test('updateProfile preserves existing lastName in displayName when only firstName is sent', async () => {
      const getSpy = jest.spyOn(User, 'getByUid').mockResolvedValue({
        uid: 'u1',
        firstName: 'John',
        lastName: 'Perera',
        displayName: 'John Perera'
      });
      const updateSpy = jest.spyOn(User, 'update').mockImplementation(async (_uid, data) => ({ uid: 'u1', ...data }));
      const res = makeRes();

      await authController.updateProfile({ user: { uid: 'u1' }, body: { firstName: 'Jane' } }, res, jest.fn());

      expect(updateSpy.mock.calls[0][1].displayName).toBe('Jane Perera');
      getSpy.mockRestore();
      updateSpy.mockRestore();
    });

    test('addToCart rejects invalid quantity (<=0 or non-integer) and missing product.id', async () => {
      const res1 = makeRes();
      await authController.addToCart({ user: { uid: 'u1' }, body: { product: { id: 1 }, size: 'M', quantity: -2 } }, res1, jest.fn());
      expect(res1.status).toHaveBeenCalledWith(400);

      const res2 = makeRes();
      await authController.addToCart({ user: { uid: 'u1' }, body: { product: { name: 'NoId' }, size: 'M', quantity: 1 } }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(400);
    });
  });
});
