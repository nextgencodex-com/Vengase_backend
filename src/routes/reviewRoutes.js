const express = require('express');
const Joi = require('joi');
const router = express.Router();
const Review = require('../models/Review');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const validate = require('../middleware/validate');
const adminDirectory = require('../services/AdminDirectory');
const { runReviewRequestCampaign } = require('../services/reviewRequestService');
const { auditLog } = require('../utils/auditLogger');
const logger = require('../utils/logger');

const createReviewSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5).required(),
  fit: Joi.string().valid('runs_small', 'true_to_size', 'runs_large').default('true_to_size'),
  title: Joi.string().trim().max(120).allow('').optional(),
  comment: Joi.string().trim().min(5).max(1000).required(),
  sizePurchased: Joi.string().trim().max(20).allow('').optional(),
  authorName: Joi.string().trim().max(80).allow('').optional()
});

const reviewCampaignSchema = Joi.object({
  dryRun: Joi.boolean().default(true),
  limit: Joi.number().integer().min(1).max(200).default(50),
  includeConfirmedPaid: Joi.boolean().default(true),
  promoCode: Joi.string().trim().max(40).allow('').optional()
});

const reviewSettingsSchema = Joi.object({
  showOnStorefront: Joi.boolean().required()
});

const toPublicReview = (rev) => {
  if (!rev) return rev;
  const { userId: _uid, authorEmail: _email, ...publicFields } = rev;
  return publicFields;
};

// Public: lightweight check whether product reviews are enabled on the storefront
router.get('/settings', async (_req, res, next) => {
  try {
    const settings = await Review.getStorefrontSettings();
    return res.status(200).json({
      success: true,
      showOnStorefront: Boolean(settings.showOnStorefront)
    });
  } catch (error) {
    logger.error('[Reviews] Failed to load review settings:', error);
    return next(error);
  }
});

// Admin: list all reviews across all products (with reviewer email/details) + visibility toggle state
router.get('/admin/all', authenticateToken, requireAdmin, async (_req, res, next) => {
  try {
    const [reviews, settings] = await Promise.all([
      Review.findAll(),
      Review.getStorefrontSettings()
    ]);
    const summary = Review.Review.summarize(reviews);
    return res.status(200).json({
      success: true,
      settings,
      summary,
      reviews
    });
  } catch (error) {
    logger.error('[Reviews] Failed to load admin review list:', error);
    return next(error);
  }
});

// Admin: toggle whether Customer Reviews & Fit appear publicly on product pages
router.patch('/admin/settings', authenticateToken, requireAdmin, validate(reviewSettingsSchema), async (req, res, next) => {
  try {
    const updated = await Review.updateStorefrontSettings({
      showOnStorefront: req.body.showOnStorefront,
      updatedBy: req.user?.email || req.user?.uid || 'admin'
    });

    auditLog('REVIEW_SETTINGS_UPDATED', {
      actor: req.user,
      ip: req.ip,
      target: 'store_settings/reviews',
      outcome: 'success',
      meta: { showOnStorefront: updated.showOnStorefront }
    });

    return res.status(200).json({
      success: true,
      settings: updated
    });
  } catch (error) {
    logger.error('[Reviews] Failed to update review settings:', error);
    return next(error);
  }
});

// Admin: preview (dryRun: true) or send (dryRun: false) review request emails to real past buyers
router.post('/request-campaign', authenticateToken, requireAdmin, validate(reviewCampaignSchema), async (req, res, next) => {
  try {
    const { dryRun, limit, includeConfirmedPaid, promoCode } = req.body;
    const summary = await runReviewRequestCampaign({
      dryRun,
      limit,
      includeConfirmedPaid,
      promoCode
    });

    if (!dryRun) {
      auditLog('REVIEW_REQUEST_CAMPAIGN_SENT', {
        actor: req.user,
        ip: req.ip,
        target: 'orders',
        outcome: 'success',
        meta: {
          eligibleCount: summary.eligibleCount,
          sent: summary.sent,
          failed: summary.failed,
          includeConfirmedPaid
        }
      });
    }

    return res.status(200).json({
      success: true,
      ...summary
    });
  } catch (error) {
    logger.error('[Reviews] Review request campaign failed:', error);
    return next(error);
  }
});

// Public: list reviews + summary + storefront visibility flag for a product
router.get('/product/:productId', async (req, res, next) => {
  try {
    const { productId } = req.params;
    const [reviews, settings] = await Promise.all([
      Review.findByProductId(productId),
      Review.getStorefrontSettings()
    ]);
    const summary = Review.Review.summarize(reviews);

    return res.status(200).json({
      success: true,
      showOnStorefront: Boolean(settings.showOnStorefront),
      summary,
      reviews: reviews.map(toPublicReview)
    });
  } catch (error) {
    logger.error('[Reviews] Failed to load product reviews:', error);
    return next(error);
  }
});

// Authenticated: submit a review for a product (1 per user per product)
router.post('/product/:productId', authenticateToken, validate(createReviewSchema), async (req, res, next) => {
  try {
    const { productId } = req.params;
    const userId = req.user.uid;
    const userEmail = req.user.email || '';

    const existing = await Review.findByUserAndProduct(userId, productId);
    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'You have already reviewed this product.'
      });
    }

    const verifiedPurchase = await Review.hasVerifiedPurchase(userId, userEmail, productId);
    const fallbackName = req.user.name || (userEmail ? userEmail.split('@')[0] : 'Vengase Customer');
    const created = await Review.create({
      productId,
      userId,
      authorName: req.body.authorName || fallbackName,
      authorEmail: userEmail,
      rating: req.body.rating,
      fit: req.body.fit,
      title: req.body.title,
      comment: req.body.comment,
      sizePurchased: req.body.sizePurchased,
      verifiedPurchase
    });

    const allReviews = await Review.findByProductId(productId);
    const summary = Review.Review.summarize(allReviews);

    return res.status(201).json({
      success: true,
      review: toPublicReview(created),
      summary
    });
  } catch (error) {
    logger.error('[Reviews] Failed to create review:', error);
    return next(error);
  }
});

// Owner or Admin: delete a review
router.delete('/:reviewId', authenticateToken, async (req, res, next) => {
  try {
    const existing = await Review.findById(req.params.reviewId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Review not found' });
    }

    const isOwner = existing.userId === req.user.uid;
    const isAdmin = isOwner ? false : await adminDirectory.isAdminUser(req.user.uid, req.user.email);
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Not authorized to delete this review' });
    }

    await Review.delete(req.params.reviewId);
    return res.status(200).json({ success: true, message: 'Review deleted' });
  } catch (error) {
    logger.error('[Reviews] Failed to delete review:', error);
    return next(error);
  }
});

module.exports = router;
