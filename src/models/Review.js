const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');
const { toTimestampMs } = require('../utils/timestamps');

const FIT_OPTIONS = ['runs_small', 'true_to_size', 'runs_large'];
const SETTINGS_COLLECTION = 'store_settings';
const SETTINGS_DOC_ID = 'reviews';

class Review {
  constructor() {
    this.collection = 'product_reviews';
  }

  static summarize(reviews = []) {
    const list = Array.isArray(reviews) ? reviews : [];
    const totalReviews = list.length;
    const ratingBreakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    const fitBreakdown = { runs_small: 0, true_to_size: 0, runs_large: 0 };
    let ratingSum = 0;

    list.forEach((r) => {
      const rating = Math.max(1, Math.min(5, Math.round(Number(r?.rating || 0))));
      if (rating >= 1 && rating <= 5) {
        ratingBreakdown[rating] += 1;
        ratingSum += rating;
      }
      if (FIT_OPTIONS.includes(r?.fit)) {
        fitBreakdown[r.fit] += 1;
      }
    });

    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : 0;

    return {
      averageRating,
      totalReviews,
      ratingBreakdown,
      fitBreakdown
    };
  }

  async getStorefrontSettings() {
    try {
      const db = getFirestore();
      const doc = await db.collection(SETTINGS_COLLECTION).doc(SETTINGS_DOC_ID).get();
      if (!doc.exists) {
        return { showOnStorefront: false };
      }
      const data = doc.data() || {};
      return {
        showOnStorefront: Boolean(data.showOnStorefront),
        updatedAt: data.updatedAt || null,
        updatedBy: data.updatedBy || null
      };
    } catch (err) {
      logger.warn(`[Review] Failed to read review settings, defaulting hidden: ${err.message}`);
      return { showOnStorefront: false };
    }
  }

  async updateStorefrontSettings({ showOnStorefront, updatedBy = '' }) {
    const db = getFirestore();
    const payload = {
      showOnStorefront: Boolean(showOnStorefront),
      updatedBy: String(updatedBy || '').trim().slice(0, 120),
      updatedAt: new Date()
    };
    await db.collection(SETTINGS_COLLECTION).doc(SETTINGS_DOC_ID).set(payload, { merge: true });
    return payload;
  }

  async findAll() {
    const db = getFirestore();
    const snapshot = await db.collection(this.collection).get();
    const reviews = [];
    snapshot.forEach((doc) => {
      reviews.push({ id: doc.id, ...doc.data() });
    });
    reviews.sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));
    return reviews;
  }

  async findByProductId(productId) {
    const db = getFirestore();
    const key = String(productId).trim();
    const snapshot = await db.collection(this.collection).where('productId', '==', key).get();
    const reviews = [];
    snapshot.forEach((doc) => {
      reviews.push({ id: doc.id, ...doc.data() });
    });
    reviews.sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));
    return reviews;
  }

  async findByUserAndProduct(userId, productId) {
    const db = getFirestore();
    const snap = await db
      .collection(this.collection)
      .where('productId', '==', String(productId).trim())
      .where('userId', '==', String(userId))
      .limit(1)
      .get();
    if (snap.empty) return null;
    return { id: snap.docs[0].id, ...snap.docs[0].data() };
  }

  async findById(reviewId) {
    const db = getFirestore();
    const doc = await db.collection(this.collection).doc(String(reviewId)).get();
    if (!doc.exists) return null;
    return { id: doc.id, ...doc.data() };
  }

  async hasVerifiedPurchase(userId, userEmail, productId) {
    try {
      const db = getFirestore();
      const targetId = String(productId).trim();
      const orders = [];

      if (userId) {
        const byUid = await db.collection('orders').where('userId', '==', userId).get();
        byUid.forEach((doc) => orders.push(doc.data()));
      }
      if (orders.length === 0 && userEmail) {
        const byEmail = await db.collection('orders').where('userEmail', '==', userEmail).get();
        byEmail.forEach((doc) => orders.push(doc.data()));
      }

      return orders.some((order) => {
        if (!order || order.orderStatus === 'cancelled') return false;
        const settled =
          ['paid', 'completed'].includes(String(order.paymentStatus || '').toLowerCase()) ||
          ['confirmed', 'shipped', 'delivered'].includes(String(order.orderStatus || '').toLowerCase());
        if (!settled) return false;
        return Array.isArray(order.items) && order.items.some((item) => String(item?.productId) === targetId);
      });
    } catch (err) {
      logger.warn(`[Review] Verified purchase check skipped: ${err.message}`);
      return false;
    }
  }

  async create(reviewData) {
    const db = getFirestore();
    const now = new Date();
    const payload = {
      productId: String(reviewData.productId).trim(),
      userId: String(reviewData.userId),
      authorName: String(reviewData.authorName || 'Vengase Customer').trim().slice(0, 80),
      authorEmail: String(reviewData.authorEmail || '').trim().toLowerCase().slice(0, 120),
      rating: Math.max(1, Math.min(5, Math.round(Number(reviewData.rating)))),
      fit: FIT_OPTIONS.includes(reviewData.fit) ? reviewData.fit : 'true_to_size',
      title: String(reviewData.title || '').trim().slice(0, 120),
      comment: String(reviewData.comment || '').trim().slice(0, 1000),
      sizePurchased: String(reviewData.sizePurchased || '').trim().slice(0, 20),
      verifiedPurchase: Boolean(reviewData.verifiedPurchase),
      createdAt: now,
      updatedAt: now
    };
    const docRef = await db.collection(this.collection).add(payload);
    return { id: docRef.id, ...payload };
  }

  async delete(reviewId) {
    const db = getFirestore();
    await db.collection(this.collection).doc(String(reviewId)).delete();
    return true;
  }
}

module.exports = new Review();
module.exports.Review = Review;
module.exports.FIT_OPTIONS = FIT_OPTIONS;
