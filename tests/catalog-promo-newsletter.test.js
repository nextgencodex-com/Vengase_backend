process.env.NODE_ENV = 'test';

const mockGet = jest.fn();
const mockUpdate = jest.fn();
const mockSet = jest.fn();
const mockWhere = jest.fn();
const mockOrderBy = jest.fn();
const mockLimit = jest.fn();
const mockDoc = jest.fn();
const mockCollection = jest.fn();

jest.mock('../config/firebase', () => ({
  initializeFirebase: jest.fn(),
  getFirestore: () => ({ collection: mockCollection }),
  getAuth: () => ({ verifyIdToken: jest.fn(), getUser: jest.fn() })
}));

const Product = require('../src/models/Product');
const PromoCode = require('../src/models/PromoCode');
const Newsletter = require('../src/models/Newsletter');
const ImageService = require('../src/services/ImageService');
const productController = require('../src/controllers/productController');
const promoCodeController = require('../src/controllers/promoCodeController');
const newsletterController = require('../src/controllers/newsletterController');
const categoryController = require('../src/controllers/categoryController');
const Category = require('../src/models/Category');

const makeRes = () => {
  const res = { headers: {} };
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

describe('BE-2: Products, Categories, PromoCodes, Newsletter & Base64 Uploads', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // B-09 & B-19: Product.findAll pagination, global sort, and null-safe descending string sort
  describe('B-09 & B-19: Product.findAll filtering, sorting, and pagination', () => {
    const sampleProducts = Array.from({ length: 25 }, (_, i) => ({
      id: 1000 + i,
      name: `Item ${String(i + 1).padStart(2, '0')}`,
      price: (25 - i) * 100, // item 0 = 2500 ... item 24 = 100
      category: 'men',
      subcategory: i % 2 === 0 ? 'tees' : 'hoodies',
      fabric: i % 3 === 0 ? undefined : `Cotton-${i}`,
      createdAt: new Date(2026, 0, i + 1)
    }));

    const setupProductQuery = (items = sampleProducts) => {
      const chain = {
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn((n) => ({
          get: jest.fn().mockResolvedValue({
            forEach: (fn) => items.slice(0, n).forEach((d) => fn({ id: String(d.id), data: () => d })),
            docs: items.slice(0, n).map((d) => ({ id: String(d.id), data: () => d }))
          })
        })),
        get: jest.fn().mockResolvedValue({
          forEach: (fn) => items.forEach((d) => fn({ id: String(d.id), data: () => d })),
          docs: items.map((d) => ({ id: String(d.id), data: () => d }))
        })
      };
      mockCollection.mockReturnValue(chain);
      return chain;
    };

    test('returns page 2 (items 11-20) when limit=10 and offset=10', async () => {
      setupProductQuery();
      const page2 = await Product.findAll({ limit: 10, offset: 10 });
      expect(page2).toHaveLength(10);
      expect(page2[0].id).toBe(1010);
    });

    test('sorts globally by price asc BEFORE applying limit=3', async () => {
      setupProductQuery();
      const cheapest = await Product.findAll({ sortBy: 'price', sortOrder: 'asc', limit: 3 });
      expect(cheapest.map((p) => p.price)).toEqual([100, 200, 300]);
    });

    test('does not crash on sortOrder=desc when some products have undefined string field', async () => {
      setupProductQuery();
      await expect(
        Product.findAll({ sortBy: 'fabric', sortOrder: 'desc' })
      ).resolves.toHaveLength(25);
    });
  });

  // B-10: jewellery vs jewelry normalization on write & getProductsByCategory
  describe('B-10: jewellery / jewelry category consistency', () => {
    test('createProduct normalizes jewellery to jewelry so queries match', async () => {
      const createSpy = jest.spyOn(Product, 'create').mockImplementation(async (data) => ({ id: 2001, ...data }));
      const req = {
        body: {
          name: 'Silver Chain',
          price: 2500,
          description: 'Sterling chain',
          category: 'jewellery',
          subcategory: 'necklaces'
        }
      };
      const res = makeRes();
      await productController.createProduct(req, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(201);
      expect(createSpy.mock.calls[0][0].category).toBe('jewelry');
      createSpy.mockRestore();
    });

    test('getProductsByCategory normalizes jewellery alias to jewelry', async () => {
      const findSpy = jest.spyOn(Product, 'findAll').mockResolvedValue([]);
      const req = { params: { category: 'jewellery' }, query: {} };
      const res = makeRes();
      await productController.getProductsByCategory(req, res, jest.fn());
      expect(findSpy).toHaveBeenCalledWith(expect.objectContaining({ category: 'jewelry' }));
      findSpy.mockRestore();
    });
  });

  // B-19: getNewArrivals Firestore timestamp sort & updateProduct gallery preservation
  describe('B-19: getNewArrivals timestamp sorting & updateProduct gallery', () => {
    test('getNewArrivals fallback sorts Firestore {_seconds} timestamps descending', async () => {
      const findAllSpy = jest.spyOn(Product, 'findAllSimple').mockResolvedValue([
        { id: 1, name: 'Old', isNewArrival: false, createdAt: { _seconds: 1700000000 } },
        { id: 2, name: 'Newest', isNewArrival: false, createdAt: { _seconds: 1730000000 } },
        { id: 3, name: 'Middle', isNewArrival: false, createdAt: { _seconds: 1715000000 } }
      ]);
      const res = makeRes();
      await productController.getNewArrivals({ query: {} }, res, jest.fn());
      const returned = res.json.mock.calls[0][0].data;
      expect(returned.map((p) => p.id)).toEqual([2, 3, 1]);
      findAllSpy.mockRestore();
    });

    test('updateProduct preserves secondary gallery images when only img changes and cleans up /uploads/', async () => {
      const findByIdSpy = jest.spyOn(Product, 'findById').mockResolvedValue({
        id: 1001,
        name: 'Tee',
        img: '/uploads/old_main.jpg',
        images: ['/uploads/old_main.jpg', '/uploads/gallery2.jpg', '/uploads/gallery3.jpg']
      });
      const saveSpy = jest.spyOn(ImageService, 'saveBase64Image').mockResolvedValue('/uploads/new_main.jpg');
      const delSpy = jest.spyOn(ImageService, 'deleteImage').mockResolvedValue(true);
      const updateSpy = jest.spyOn(Product, 'update').mockImplementation(async (_id, data) => ({ id: 1001, ...data }));

      const req = {
        params: { id: '1001' },
        body: { img: 'data:image/png;base64,' + 'A'.repeat(200) }
      };
      const res = makeRes();
      await productController.updateProduct(req, res, jest.fn());

      expect(delSpy).toHaveBeenCalledWith('/uploads/old_main.jpg');
      expect(updateSpy.mock.calls[0][1].images).toEqual([
        '/uploads/new_main.jpg',
        '/uploads/gallery2.jpg',
        '/uploads/gallery3.jpg'
      ]);

      findByIdSpy.mockRestore();
      saveSpy.mockRestore();
      delSpy.mockRestore();
      updateSpy.mockRestore();
    });
  });

  // B-11 & B-16 & B-19: PromoCode unlimited usageLimit, findByCode id, and 400 validation errors
  describe('B-11 & B-16: PromoCode nullable limits, doc.id, and 400 error mapping', () => {
    test('creating a promo without usageLimit or maxDiscountAmount keeps them null and passes validation', () => {
      const formatted = PromoCode.formatDocument({
        code: 'WELCOME10',
        discountType: 'percentage',
        discountValue: 10
      });
      expect(formatted.usageLimit).toBeNull();
      expect(formatted.maxDiscountAmount).toBeNull();
      expect(() => PromoCode.validateDefinition(formatted)).not.toThrow();
    });

    test('partial update on an unlimited promo preserves usageLimit: null and maxDiscountAmount: null', () => {
      const existing = {
        code: 'WELCOME10',
        discountType: 'percentage',
        discountValue: 10,
        minOrderAmount: 0,
        maxDiscountAmount: null,
        usageLimit: null,
        usedCount: 5,
        isActive: true
      };
      const merged = PromoCode.formatDocument({ isActive: false }, existing);
      expect(merged.usageLimit).toBeNull();
      expect(merged.maxDiscountAmount).toBeNull();
      expect(() => PromoCode.validateDefinition(merged)).not.toThrow();
    });

    test('PromoCode.findByCode includes doc.id when document data omits id field', async () => {
      mockCollection.mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            get: jest.fn().mockResolvedValue({
              empty: false,
              docs: [{ id: 'doc-promo-99', data: () => ({ code: 'SAVE10', discountValue: 10 }) }]
            })
          })
        })
      });
      const promo = await PromoCode.findByCode('SAVE10');
      expect(promo.id).toBe('doc-promo-99');
    });

    test('promoCodeController.createPromoCode returns 400 (not 500) on percentage > 100', async () => {
      const createSpy = jest.spyOn(PromoCode, 'create').mockRejectedValue(
        new Error('Percentage discount cannot exceed 100')
      );
      const res = makeRes();
      const next = jest.fn();
      await promoCodeController.createPromoCode({ body: { code: 'BAD', discountType: 'percentage', discountValue: 150 } }, res, next);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
      createSpy.mockRestore();
    });
  });

  // B-20: Newsletter duplicate phone overwrite, safe date, CSV Phone column, Category null-guard, Base64 SVG block
  describe('B-20: Newsletter, Category, and Base64 MIME safety', () => {
    test('Newsletter.subscribe does not overwrite existing subscriber phone on duplicate email', async () => {
      const docUpdate = jest.fn();
      mockCollection.mockReturnValue({
        doc: jest.fn().mockReturnValue({
          get: jest.fn().mockResolvedValue({
            exists: true,
            data: () => ({ email: 'user@example.com', phone: '+94771112222' })
          }),
          update: docUpdate
        })
      });
      const newsletter = new Newsletter();
      const result = await newsletter.subscribe('user@example.com', '+94779999999');
      expect(result.success).toBe(false);
      expect(docUpdate).not.toHaveBeenCalled();
    });

    test('Newsletter.exportAllAsArray handles Date/ISO subscribedAt and exportSubscriptions includes Phone column', async () => {
      mockCollection.mockReturnValue({
        orderBy: jest.fn().mockReturnValue({
          get: jest.fn().mockResolvedValue({
            forEach: (fn) => {
              fn({
                id: 'sub1',
                data: () => ({
                  email: '=CMD()@evil.com',
                  phone: '+94771234567',
                  subscribedAt: new Date('2026-10-01T00:00:00Z'),
                  status: 'active'
                })
              });
            }
          })
        })
      });
      const res = makeRes();
      await newsletterController.exportSubscriptions({}, res, jest.fn());
      const csv = res.send.mock.calls[0][0];
      expect(csv.split('\n')[0]).toBe('Email,Phone,Subscribed Date,Status');
      expect(csv).toContain("'=CMD()@evil.com");
      expect(csv).toContain("'+94771234567");
    });

    test('categoryController.deleteSubcategory returns 404 (not 500) when subcategories field is undefined', async () => {
      const findSpy = jest.spyOn(Category, 'findById').mockResolvedValue({ id: 'cat-1', name: 'men' });
      const res = makeRes();
      const next = jest.fn();
      await categoryController.deleteSubcategory({ params: { id: 'cat-1', subId: 'sub-1' } }, res, next);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(next).not.toHaveBeenCalled();
      findSpy.mockRestore();
    });

    test('ImageService.saveBase64Image rejects image/svg+xml data URIs', async () => {
      const svgBase64 = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' + ' '.repeat(120) + '</svg>').toString('base64');
      await expect(ImageService.saveBase64Image(svgBase64)).rejects.toThrow();
    });
  });
});
