process.env.NODE_ENV = 'test';
process.env.WEBSITE_LINK = 'https://vengase.com';

const request = require('supertest');

jest.mock('../src/models/Product', () => ({
  findAll: jest.fn()
}));
jest.mock('../src/models/Category', () => ({
  findAll: jest.fn()
}));

const Product = require('../src/models/Product');
const Category = require('../src/models/Category');
const { createApp } = require('../src/app');

describe('Dynamic XML Sitemap (/sitemap.xml)', () => {
  const app = createApp();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('returns valid XML including live products and categories while excluding discontinued items', async () => {
    Category.findAll.mockResolvedValue([
      { name: 'unisex', subcategories: [{ value: 't-shirts-shirts' }] },
      { name: 'jewelry', subcategories: [{ value: 'rings' }] }
    ]);
    Product.findAll.mockResolvedValue([
      { id: 1001, name: 'Signature Polo', status: 'instock', updatedAt: new Date('2026-12-10T00:00:00Z') },
      { id: 1002, name: 'Discontinued Item', status: 'discontinued' }
    ]);

    const res = await request(app).get('/sitemap.xml');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/xml/);
    expect(res.text).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(res.text).toContain('<loc>https://vengase.com/</loc>');
    expect(res.text).toContain('<loc>https://vengase.com/unisex/t-shirts-shirts</loc>');
    expect(res.text).toContain('<loc>https://vengase.com/jewellery/rings</loc>');
    expect(res.text).toContain('<loc>https://vengase.com/product/1001</loc>');
    expect(res.text).toContain('<lastmod>2026-12-10</lastmod>');
    expect(res.text).not.toContain('/product/1002');
  });
});
