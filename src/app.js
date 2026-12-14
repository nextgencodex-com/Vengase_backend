const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const path = require('path');

const logger = require('./utils/logger');
const productRoutes = require('./routes/productRoutes');
const categoryRoutes = require('./routes/categoryRoutes');
const orderRoutes = require('./routes/orderRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const adminRoutes = require('./routes/adminRoutes');
const authRoutes = require('./routes/authRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const promoCodeRoutes = require('./routes/promoCodeRoutes');
const newsletterRoutes = require('./routes/newsletterRoutes');
const contactRoutes = require('./routes/contactRoutes');
const sitemapRoutes = require('./routes/sitemapRoutes');
const reviewRoutes = require('./routes/reviewRoutes');
const cartRecoveryRoutes = require('./routes/cartRecoveryRoutes');
const errorHandler = require('./middleware/errorHandler');
const notFound = require('./middleware/notFound');

// Parse TRUST_PROXY safely so numeric/boolean env strings never crash proxy-addr
const parseTrustProxy = (raw) => {
  if (raw === undefined || raw === null || raw === '') return 1;
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return String(raw).trim();
};

/**
 * Composition root seam for the Express HTTP application.
 * Allows tests to instantiate an isolated app with optional adapter/router overrides
 * without booting a listening socket or side-effectful background timers.
 */
const createApp = (options = {}) => {
  const app = express();
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const routeOverrides = options.routes || {};

  // Security headers (allow cross-origin static asset loading for storefront)
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: process.env.NODE_ENV === 'production'
      ? { maxAge: 31536000, includeSubDomains: true, preload: true }
      : false
  }));

  app.set('trust proxy', parseTrustProxy(options.trustProxy ?? process.env.TRUST_PROXY));

  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const defaultOrigins = [
    'http://localhost:5173',
    'http://localhost:3000',
    'https://vengase.com',
    'https://www.vengase.com',
    'https://webxpay.com',
    'https://stagingxpay.info'
  ];

  const corsAllowlist = Array.from(new Set([...defaultOrigins, ...allowedOrigins]));
  const CORS_ALLOW_ALL = String(process.env.CORS_ALLOW_ALL || 'false').toLowerCase() === 'true';

  const corsOptions = {
    origin: (origin, callback) => {
      if (CORS_ALLOW_ALL && process.env.NODE_ENV !== 'production') {
        return callback(null, true);
      }

      if (!origin || corsAllowlist.includes(origin)) {
        return callback(null, true);
      }

      logger.warn(`CORS blocked origin: ${origin}`);
      const corsErr = new Error(`Origin ${origin} not allowed by CORS`);
      corsErr.statusCode = 403;
      return callback(corsErr);
    },
    credentials: !(CORS_ALLOW_ALL && process.env.NODE_ENV !== 'production'),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
    optionsSuccessStatus: 200
  };

  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));

  const skipRateLimit = options.disableRateLimit
    ? () => true
    : () => process.env.NODE_ENV === 'test';

  const rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW || 15) * 60 * 1000;

  const apiLimiter = rateLimit({
    windowMs: rateLimitWindowMs,
    max: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 300),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: 'Too many requests from this IP, please try again later.'
    },
    skip: (req) => (
      skipRateLimit() ||
      req.method === 'OPTIONS' ||
      req.originalUrl === '/health' ||
      req.originalUrl.startsWith('/images') ||
      req.originalUrl.startsWith('/uploads') ||
      (req.method === 'GET' && (
        req.originalUrl.includes('/products') ||
        req.originalUrl.includes('/categories') ||
        req.originalUrl.includes('/reviews')
      ))
    )
  });

  const strictPublicLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.STRICT_RATE_LIMIT_MAX || 25),
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipRateLimit,
    message: {
      success: false,
      error: 'Too many requests. Please wait a few minutes before trying again.'
    }
  });

  const checkoutLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.CHECKOUT_RATE_LIMIT_MAX || 40),
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipRateLimit,
    message: {
      success: false,
      error: 'Too many checkout or payment requests. Please try again shortly.'
    }
  });

  app.use(morgan('combined', { stream: { write: (message) => logger.info(message.trim()) } }));

  // Large 25MB limit strictly for product/upload routes; 1MB global limit elsewhere
  const largeBodyParser = express.json({ limit: '25mb' });
  app.use('/api/v1/products', largeBodyParser);
  app.use('/api/v1/upload', largeBodyParser);

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Static files
  app.use('/uploads', express.static(path.join(rootDir, 'public/uploads')));
  app.use('/images', express.static(path.join(rootDir, 'public/images')));
  app.use('/images', express.static(path.join(rootDir, '../vengase-website/public/images')));

  // Dynamic XML Sitemap for Google Search Console (lists all live products & categories)
  app.use('/sitemap.xml', sitemapRoutes);

  // Health check
  app.get('/health', (req, res) => {
    res.status(200).json({
      status: 'OK',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV
    });
  });

  // Prevent caching of dynamic API and private data responses
  app.use('/api/v1', (req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');
    next();
  });

  // API Rate Limiters
  app.use('/api/v1', apiLimiter);
  app.use('/api/v1/auth/register', strictPublicLimiter);
  app.use('/api/v1/auth/signin', strictPublicLimiter);
  app.use('/api/v1/contact/send', strictPublicLimiter);
  app.use('/api/v1/newsletter/subscribe', strictPublicLimiter);
  app.use('/api/v1/promo-codes/validate', strictPublicLimiter);
  app.post('/api/v1/reviews/product/:productId', strictPublicLimiter);
  app.post('/api/v1/cart-recovery/checkpoint', strictPublicLimiter);
  app.post('/api/v1/orders', checkoutLimiter);
  app.post('/api/v1/payment/generate', checkoutLimiter);
  app.post('/api/v1/payment/payzy/generate', checkoutLimiter);
  app.post('/api/v1/payment/mintpay/generate', checkoutLimiter);
  app.post('/api/v1/payment/onepay/generate', checkoutLimiter);

  // Domain Routers
  app.use('/api/v1/products', routeOverrides.products || productRoutes);
  app.use('/api/v1/categories', routeOverrides.categories || categoryRoutes);
  app.use('/api/v1/orders', routeOverrides.orders || orderRoutes);
  app.use('/api/v1/upload', routeOverrides.upload || uploadRoutes);
  app.use('/api/v1/admin', routeOverrides.admin || adminRoutes);
  app.use('/api/v1/auth', routeOverrides.auth || authRoutes);
  app.use('/api/v1/payment', routeOverrides.payment || paymentRoutes);
  app.use('/api/v1/promo-codes', routeOverrides.promoCodes || promoCodeRoutes);
  app.use('/api/v1/newsletter', routeOverrides.newsletter || newsletterRoutes);
  app.use('/api/v1/contact', routeOverrides.contact || contactRoutes);
  app.use('/api/v1/reviews', routeOverrides.reviews || reviewRoutes);
  app.use('/api/v1/cart-recovery', routeOverrides.cartRecovery || cartRecoveryRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
};

module.exports = {
  createApp,
  parseTrustProxy
};
