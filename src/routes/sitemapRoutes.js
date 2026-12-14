const express = require('express');
const router = express.Router();
const Product = require('../models/Product');
const Category = require('../models/Category');
const logger = require('../utils/logger');
const { toDate } = require('../utils/timestamps');

const SITE_URL = (process.env.WEBSITE_LINK || 'https://vengase.com').replace(/\/+$/, '');

const escapeXml = (str) => String(str ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const formatLastMod = (rawDate) => {
  const d = toDate(rawDate);
  if (!d) return '';
  return `<lastmod>${d.toISOString().split('T')[0]}</lastmod>`;
};

const STATIC_PATHS = [
  { path: '/', changefreq: 'daily', priority: '1.0' },
  { path: '/new-arrivals', changefreq: 'daily', priority: '0.9' },
  { path: '/men', changefreq: 'weekly', priority: '0.9' },
  { path: '/unisex', changefreq: 'weekly', priority: '0.9' },
  { path: '/accessories', changefreq: 'weekly', priority: '0.8' },
  { path: '/jewellery', changefreq: 'weekly', priority: '0.8' },
  { path: '/gift-cards', changefreq: 'monthly', priority: '0.7' },
  { path: '/about', changefreq: 'monthly', priority: '0.6' },
  { path: '/contact', changefreq: 'monthly', priority: '0.6' },
  { path: '/shipping-policy', changefreq: 'yearly', priority: '0.4' },
  { path: '/return-exchange-policy', changefreq: 'yearly', priority: '0.4' },
  { path: '/privacy-policy', changefreq: 'yearly', priority: '0.3' },
  { path: '/terms-and-conditions', changefreq: 'yearly', priority: '0.3' }
];

router.get('/', async (req, res) => {
  try {
    const [products, categories] = await Promise.all([
      Product.findAll().catch((err) => {
        logger.warn(`[Sitemap] Failed to load products: ${err.message}`);
        return [];
      }),
      Category.findAll().catch((err) => {
        logger.warn(`[Sitemap] Failed to load categories: ${err.message}`);
        return [];
      })
    ]);

    const seenUrls = new Set();
    const urlEntries = [];

    const addUrl = (locPath, { changefreq = 'weekly', priority = '0.7', lastmod = '' } = {}) => {
      const normalizedPath = locPath.startsWith('/') ? locPath : `/${locPath}`;
      const fullUrl = `${SITE_URL}${normalizedPath}`;
      if (seenUrls.has(fullUrl)) return;
      seenUrls.add(fullUrl);
      urlEntries.push(
        `  <url><loc>${escapeXml(fullUrl)}</loc>${lastmod}<changefreq>${changefreq}</changefreq><priority>${priority}</priority></url>`
      );
    };

    STATIC_PATHS.forEach((item) => addUrl(item.path, item));

    (Array.isArray(categories) ? categories : []).forEach((cat) => {
      const rawName = String(cat?.name || '').trim().toLowerCase();
      if (!rawName) return;
      const slug = rawName === 'jewelry' ? 'jewellery' : encodeURIComponent(rawName);
      addUrl(`/${slug}`, { changefreq: 'weekly', priority: '0.85' });
      (Array.isArray(cat?.subcategories) ? cat.subcategories : []).forEach((sub) => {
        const subSlug = String(sub?.value || '').trim();
        if (subSlug) {
          addUrl(`/${slug}/${encodeURIComponent(subSlug)}`, { changefreq: 'weekly', priority: '0.8' });
        }
      });
    });

    (Array.isArray(products) ? products : []).forEach((product) => {
      if (!product || product.id === undefined || product.id === null) return;
      if (product.status === 'discontinued') return;
      addUrl(`/product/${encodeURIComponent(String(product.id))}`, {
        changefreq: 'weekly',
        priority: '0.8',
        lastmod: formatLastMod(product.updatedAt || product.createdAt)
      });
    });

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlEntries.join('\n')}\n</urlset>\n`;

    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.status(200).send(xml);
  } catch (error) {
    logger.error('[Sitemap] Generation failed:', error);
    return res.status(500).type('text/plain').send('Failed to generate sitemap');
  }
});

module.exports = router;
