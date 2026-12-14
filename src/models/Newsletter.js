const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');

class Newsletter {
  constructor() {
    this.db = null;
    this.collection = 'newsletter_subscriptions';
  }

  getDocIdFromEmail(email = '') {
    return encodeURIComponent(String(email || '').trim().toLowerCase());
  }

  // Lazy initialization of Firestore
  getDb() {
    if (!this.db) {
      this.db = getFirestore();
    }
    return this.db;
  }

  // Subscribe email to newsletter
  async subscribe(email, phone = null) {
    try {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const docId = this.getDocIdFromEmail(normalizedEmail);
      const docRef = this.getDb().collection(this.collection).doc(docId);
      const existingDoc = await docRef.get();

      if (existingDoc.exists) {
        // Do not allow unauthenticated duplicate requests to overwrite an existing subscriber's phone
        return {
          success: false,
          message: 'Email already subscribed to newsletter',
          data: { id: existingDoc.id, ...existingDoc.data() }
        };
      }

      // Add new subscription
      const newSubscription = {
        email: normalizedEmail,
        subscribedAt: new Date(),
        updatedAt: new Date(),
        status: 'Active'
      };

      if (phone) {
        newSubscription.phone = phone;
      }

      await docRef.set(newSubscription);

      logger.info(`Newsletter subscription created: ${normalizedEmail}`);

      return {
        success: true,
        message: 'Successfully subscribed to newsletter',
        data: { id: docRef.id, ...newSubscription }
      };
    } catch (error) {
      logger.error('Error subscribing to newsletter:', error);
      throw error;
    }
  }

  // Get all newsletter subscriptions
  async getAll() {
    try {
      const snapshot = await this.getDb()
        .collection(this.collection)
        .orderBy('subscribedAt', 'desc')
        .get();

      const subscriptions = [];
      snapshot.forEach(doc => {
        subscriptions.push({
          id: doc.id,
          _id: doc.id,
          ...doc.data()
        });
      });

      logger.info(`Retrieved ${subscriptions.length} newsletter subscriptions`);

      return subscriptions;
    } catch (error) {
      logger.error('Error getting newsletter subscriptions:', error);
      throw error;
    }
  }

  // Get subscription by ID
  async getById(id) {
    try {
      const doc = await this.getDb()
        .collection(this.collection)
        .doc(id)
        .get();

      if (!doc.exists) {
        return null;
      }

      return {
        id: doc.id,
        _id: doc.id,
        ...doc.data()
      };
    } catch (error) {
      logger.error('Error getting newsletter subscription:', error);
      throw error;
    }
  }

  // Delete subscription
  async delete(id) {
    try {
      await this.getDb()
        .collection(this.collection)
        .doc(id)
        .delete();

      logger.info(`Newsletter subscription deleted: ${id}`);

      return { success: true, message: 'Subscription deleted successfully' };
    } catch (error) {
      logger.error('Error deleting newsletter subscription:', error);
      throw error;
    }
  }

  // Get subscriptions count
  async getCount() {
    try {
      const snapshot = await this.getDb()
        .collection(this.collection)
        .count()
        .get();

      return snapshot.data().count;
    } catch (error) {
      logger.error('Error getting newsletter subscription count:', error);
      throw error;
    }
  }

  // Search subscriptions by email
  async searchByEmail(email) {
    try {
      const snapshot = await this.getDb()
        .collection(this.collection)
        .where('email', '==', email)
        .get();

      const subscriptions = [];
      snapshot.forEach(doc => {
        subscriptions.push({
          id: doc.id,
          _id: doc.id,
          ...doc.data()
        });
      });

      return subscriptions;
    } catch (error) {
      logger.error('Error searching newsletter subscriptions:', error);
      throw error;
    }
  }

  // Export all subscriptions as array for CSV
  async exportAllAsArray() {
    try {
      const subscriptions = await this.getAll();
      const formatSubDate = (val) => {
        if (!val) return '';
        if (typeof val.toDate === 'function') return val.toDate().toLocaleDateString();
        if (typeof val._seconds === 'number') return new Date(val._seconds * 1000).toLocaleDateString();
        if (typeof val.seconds === 'number') return new Date(val.seconds * 1000).toLocaleDateString();
        const parsed = new Date(val);
        return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleDateString();
      };
      return subscriptions.map(sub => ({
        Email: sub.email,
        Phone: sub.phone || '',
        'Subscribed Date': formatSubDate(sub.subscribedAt),
        Status: sub.status
      }));
    } catch (error) {
      logger.error('Error exporting newsletter subscriptions:', error);
      throw error;
    }
  }
}

module.exports = Newsletter;
