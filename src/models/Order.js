const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');
const { toTimestampMs } = require('../utils/timestamps');
const { NotFoundError } = require('../utils/AppError');

class Order {
  constructor() {
    this.collection = 'orders';
  }

  /**
   * Resolve a Firestore DocumentReference by document ID or legacy orderId field.
   * Centralized repository lookup so no caller duplicates doc(id)/where('orderId') logic.
   */
  async _resolveRef(orderId) {
    const db = getFirestore();
    const ref = db.collection(this.collection).doc(orderId);
    if ((await ref.get()).exists) return ref;
    const snapshot = await db.collection(this.collection).where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) throw new NotFoundError('Order not found');
    return snapshot.docs[0].ref;
  }

  // Generate unique order ID (format: ORD-20260108-XXXXX)
  async generateOrderId() {
    try {
      const db = getFirestore();
      const today = new Date();
      const dateStr = today.toISOString().slice(0, 10).replace(/-/g, ''); // YYYYMMDD

      if (typeof db.runTransaction === 'function') {
        const counterRef = db.collection('_counters').doc(`orders-${dateStr}`);
        const seq = await db.runTransaction(async (tx) => {
          const counterDoc = await tx.get(counterRef);
          const next = (counterDoc.exists ? Number(counterDoc.data().seq || 0) : 0) + 1;
          tx.set(counterRef, { seq: next, updatedAt: new Date() }, { merge: true });
          return next;
        });
        const orderId = `ORD-${dateStr}-${String(seq).padStart(5, '0')}`;
        logger.info(`Generated order ID: ${orderId}`);
        return orderId;
      }

      const snapshot = await db.collection(this.collection)
        .where('orderId', '>=', `ORD-${dateStr}-00000`)
        .where('orderId', '<=', `ORD-${dateStr}-99999`)
        .orderBy('orderId', 'desc')
        .limit(1)
        .get();

      let orderNumber = 1;
      if (!snapshot.empty) {
        const lastOrderId = snapshot.docs[0].data().orderId;
        const lastNumber = parseInt(lastOrderId.split('-')[2], 10);
        orderNumber = lastNumber + 1;
      }

      const orderId = `ORD-${dateStr}-${orderNumber.toString().padStart(5, '0')}`;
      logger.info(`Generated order ID: ${orderId}`);
      return orderId;
    } catch (error) {
      logger.error('Error generating order ID:', error);
      return `ORD-${Date.now()}`;
    }
  }

  async create(orderData) {
    try {
      const db = getFirestore();
      const orderId = await this.generateOrderId();

      const order = {
        orderId,
        userId: orderData.userId || null,
        userEmail: orderData.userEmail,
        userName: orderData.userName,
        items: orderData.items || [],
        subtotalAmount: parseFloat(orderData.subtotalAmount || orderData.totalAmount || 0),
        shippingAmount: parseFloat(orderData.shippingAmount || 0),
        discountAmount: parseFloat(orderData.discountAmount || 0),
        promoCode: orderData.promoCode || null,
        promoCodeId: orderData.promoCodeId || null,
        totalAmount: parseFloat(orderData.totalAmount),
        shippingAddress: orderData.shippingAddress,
        phone: orderData.phone,
        paymentMethod: orderData.paymentMethod || 'pending',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        notes: orderData.notes || '',
        paymentMeta: orderData.paymentMeta || null,
        createdAt: new Date(),
        updatedAt: new Date()
      };

      const orderRef = db.collection(this.collection).doc(orderId);
      await orderRef.set(order);

      logger.info(`Order created: ${orderId}`);
      return order;
    } catch (error) {
      logger.error('Error creating order:', error);
      throw error;
    }
  }

  async findById(orderId) {
    try {
      const db = getFirestore();
      const doc = await db.collection(this.collection).doc(orderId).get();
      if (doc.exists) return doc.data();

      const querySnapshot = await db.collection(this.collection).where('orderId', '==', orderId).limit(1).get();
      if (!querySnapshot.empty) {
        return querySnapshot.docs[0].data();
      }
      return null;
    } catch (error) {
      logger.error('Error finding order by ID:', error);
      throw error;
    }
  }

  async findByOnepayTransactionId(transactionId) {
    const db = getFirestore();
    const ordersCol = db.collection(this.collection);
    let snap = await ordersCol
      .where('paymentMeta.onepay_transaction_ids', 'array-contains', transactionId)
      .limit(1)
      .get();
    if (snap.empty) {
      snap = await ordersCol
        .where('paymentMeta.onepay_transaction_id', '==', transactionId)
        .limit(1)
        .get();
    }
    return snap.empty ? null : snap.docs[0].data();
  }

  async updatePaymentMeta(orderId, paymentMeta, extraFields = {}) {
    const ref = await this._resolveRef(orderId);
    await ref.update({
      ...extraFields,
      paymentMeta
    });
  }

  async findAll(filters = {}) {
    try {
      const db = getFirestore();
      let query = db.collection(this.collection);

      if (filters.orderStatus) {
        query = query.where('orderStatus', '==', filters.orderStatus);
      }
      if (filters.paymentStatus) {
        query = query.where('paymentStatus', '==', filters.paymentStatus);
      }
      if (filters.userId) {
        query = query.where('userId', '==', filters.userId);
      }

      let snapshot;
      try {
        let orderedQuery = query.orderBy('createdAt', 'desc');
        if (filters.limit) {
          orderedQuery = orderedQuery.limit(parseInt(filters.limit, 10));
        }
        snapshot = await orderedQuery.get();
      } catch (indexError) {
        logger.warn('Query with orderBy failed, falling back to memory sort:', indexError.message);
        snapshot = await query.get();
      }

      const orders = [];
      snapshot.forEach((doc) => {
        orders.push(doc.data());
      });

      orders.sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));

      if (filters.limit && orders.length > parseInt(filters.limit, 10)) {
        return orders.slice(0, parseInt(filters.limit, 10));
      }

      return orders;
    } catch (error) {
      logger.error('Error finding orders:', error);
      throw error;
    }
  }

  async findByUserId(userId, userEmail = null) {
    try {
      const db = getFirestore();
      const ordersMap = new Map();

      if (userId) {
        try {
          const snapshot1 = await db.collection(this.collection).where('userId', '==', userId).get();
          snapshot1.forEach((doc) => {
            const data = doc.data();
            ordersMap.set(data.orderId || doc.id, data);
          });
        } catch (e) {
          logger.warn(`Error querying orders by userId: ${e.message}`);
        }
      }

      if (userEmail) {
        try {
          const snapshot2 = await db.collection(this.collection).where('userEmail', '==', userEmail).get();
          snapshot2.forEach((doc) => {
            const data = doc.data();
            ordersMap.set(data.orderId || doc.id, data);
          });
        } catch (e) {
          logger.warn(`Error querying orders by userEmail: ${e.message}`);
        }
      }

      const orders = Array.from(ordersMap.values());
      orders.sort((a, b) => toTimestampMs(b.createdAt) - toTimestampMs(a.createdAt));
      return orders;
    } catch (error) {
      logger.error('Error finding orders by user ID:', error);
      throw error;
    }
  }

  async updateOrderStatus(orderId, status) {
    try {
      const orderRef = await this._resolveRef(orderId);
      const now = new Date();
      const updatePayload = {
        orderStatus: status,
        updatedAt: now
      };
      if (String(status || '').trim().toLowerCase() === 'delivered') {
        updatePayload.deliveredAt = now;
      }
      await orderRef.update(updatePayload);

      logger.info(`Order ${orderId} status updated to: ${status}`);
      const updatedDoc = await orderRef.get();
      return updatedDoc.data();
    } catch (error) {
      logger.error('Error updating order status:', error);
      throw error;
    }
  }

  async updatePaymentStatus(orderId, status) {
    try {
      const orderRef = await this._resolveRef(orderId);
      await orderRef.update({
        paymentStatus: status,
        updatedAt: new Date()
      });

      logger.info(`Order ${orderId} payment status updated to: ${status}`);
      const updatedDoc = await orderRef.get();
      return updatedDoc.data();
    } catch (error) {
      logger.error('Error updating payment status:', error);
      throw error;
    }
  }

  async confirmOnepayPayment(orderId, transactionId) {
    const db = getFirestore();
    const ref = await this._resolveRef(orderId);
    await db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      const order = doc.data();
      const knownTxIds = Array.isArray(order?.paymentMeta?.onepay_transaction_ids)
        ? order.paymentMeta.onepay_transaction_ids
        : (order?.paymentMeta?.onepay_transaction_id ? [order.paymentMeta.onepay_transaction_id] : []);
      if (!order || order.paymentMethod !== 'onepay' || !knownTxIds.includes(transactionId)) {
        throw new Error('OnePay transaction does not match order');
      }
      if (['paid', 'completed', 'refunded'].includes(order.paymentStatus)) return;
      transaction.update(ref, {
        paymentStatus: 'paid',
        orderStatus: order.orderStatus === 'pending' ? 'confirmed' : order.orderStatus,
        updatedAt: new Date()
      });
    });
  }

  // Idempotent: repeat callbacks never reset a shipped/delivered/cancelled order.
  async markPaymentPaid(orderId) {
    const db = getFirestore();
    const ref = await this._resolveRef(orderId);
    await db.runTransaction(async (transaction) => {
      const order = (await transaction.get(ref)).data();
      if (!order || ['paid', 'completed', 'refunded'].includes(order.paymentStatus)) return;
      transaction.update(ref, {
        paymentStatus: 'paid',
        orderStatus: !order.orderStatus || order.orderStatus === 'pending' ? 'confirmed' : order.orderStatus,
        updatedAt: new Date()
      });
    });
    logger.info(`Order ${orderId} payment marked as paid`);
  }

  // A late or replayed failure must never downgrade a paid order.
  async markPaymentFailed(orderId) {
    const db = getFirestore();
    const ref = await this._resolveRef(orderId);
    await db.runTransaction(async (transaction) => {
      const order = (await transaction.get(ref)).data();
      if (!order || ['paid', 'completed', 'refunded'].includes(order.paymentStatus)) return;
      transaction.update(ref, { paymentStatus: 'failed', updatedAt: new Date() });
    });
  }

  // Shown to admin; also stops the reconciler from re-checking this order.
  async flagPaymentReview(orderId, reason) {
    const ref = await this._resolveRef(orderId);
    await ref.update({
      paymentReviewRequired: true,
      paymentReviewReason: reason,
      updatedAt: new Date()
    });
  }

  async getStats() {
    try {
      const db = getFirestore();
      const snapshot = await db.collection(this.collection).get();

      let totalOrders = 0;
      let totalRevenue = 0;
      let pendingOrders = 0;
      let completedOrders = 0;
      let cancelledOrders = 0;

      snapshot.forEach((doc) => {
        const order = doc.data();
        const paymentStatus = String(order.paymentStatus || '').trim().toLowerCase();
        totalOrders++;

        if (['completed', 'paid'].includes(paymentStatus)) {
          totalRevenue += Number(order.totalAmount || 0);
        }

        if (order.orderStatus === 'pending' || order.orderStatus === 'confirmed') {
          pendingOrders++;
        } else if (order.orderStatus === 'delivered') {
          completedOrders++;
        } else if (order.orderStatus === 'cancelled') {
          cancelledOrders++;
        }
      });

      return {
        totalOrders,
        totalRevenue,
        pendingOrders,
        completedOrders,
        cancelledOrders
      };
    } catch (error) {
      logger.error('Error getting order stats:', error);
      throw error;
    }
  }

  async delete(orderId) {
    try {
      const resolved = await this._resolveRef(orderId);
      const ref = resolved?.ref || resolved;
      if (!ref || typeof ref.delete !== 'function') {
        throw new NotFoundError('Order not found');
      }
      await ref.delete();
      logger.info(`Order ${orderId} deleted successfully`);
      return true;
    } catch (error) {
      logger.error('Error deleting order:', error);
      throw error;
    }
  }
}

module.exports = new Order();
