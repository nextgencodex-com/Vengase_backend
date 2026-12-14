const { getFirestore } = require('../../config/firebase');
const logger = require('../utils/logger');

class Product {
  constructor() {
    this.collection = 'products';
  }

  async create(productData) {
    try {
      const db = getFirestore();
      
      // Generate integer ID for compatibility with frontend
      const id = await this.generateIntegerId();
      const productRef = db.collection(this.collection).doc(id.toString());
      
      const product = {
        ...productData,
        id: id,
        createdAt: new Date(),
        updatedAt: new Date()
      };

      await productRef.set(product);
      logger.info(`Product created with ID: ${id}`);
      
      return product;
    } catch (error) {
      logger.error('Error creating product:', error);
      throw error;
    }
  }

  async generateIntegerId() {
    try {
      const db = getFirestore();
      // Start from ID 1000 to avoid conflicts with static products (IDs 1-22)
      const MIN_DYNAMIC_ID = 1000;
      
      try {
        const snapshot = await db.collection(this.collection)
          .where('id', '>=', MIN_DYNAMIC_ID)
          .orderBy('id', 'desc')
          .limit(1)
          .get();
        
        if (snapshot.empty) {
          return MIN_DYNAMIC_ID;
        }
        
        const lastProduct = snapshot.docs[0].data();
        return (lastProduct.id || MIN_DYNAMIC_ID - 1) + 1;
      } catch (indexError) {
        // Fallback if composite index not available
        logger.warn('generateIntegerId index error, using fallback:', indexError.message);
        const snapshot = await db.collection(this.collection).get();
        let maxId = MIN_DYNAMIC_ID - 1;
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data.id && data.id >= MIN_DYNAMIC_ID) {
            maxId = Math.max(maxId, data.id);
          }
        });
        return maxId + 1;
      }
    } catch (error) {
      logger.warn('Error generating ID, using timestamp:', error);
      return Date.now();
    }
  }

  async findById(id) {
    try {
      const db = getFirestore();
      const doc = await db.collection(this.collection).doc(id.toString()).get();
      
      if (!doc.exists) {
        return null;
      }
      
      return doc.data();
    } catch (error) {
      logger.error('Error finding product by ID:', error);
      throw error;
    }
  }

  async findAll(filters = {}) {
    try {
      const db = getFirestore();
      let query = db.collection(this.collection);

      // Only use simple queries to avoid index requirements
      // If we have category filter, use it as the primary filter
      if (filters.category) {
        query = query.where('category', '==', filters.category);
        // Don't add orderBy when we have where clauses to avoid composite index requirement
      } else {
        // Only add orderBy when no filters to avoid index requirements
        query = query.orderBy('createdAt', 'desc');
      }

      // Do NOT apply Firestore limit() before in-memory filters, sorting, and offset
      const snapshot = await query.get();
      let products = [];
      
      snapshot.forEach(doc => {
        products.push(doc.data());
      });

      // Apply additional filters in memory to avoid index requirements
      if (filters.subcategory) {
        products = products.filter(product => 
          product.subcategory === filters.subcategory
        );
      }
      
      if (filters.status) {
        products = products.filter(product => 
          product.status === filters.status
        );
      }

      if (filters.minPrice !== undefined && filters.minPrice !== null && filters.minPrice !== '') {
        const minPrice = parseFloat(filters.minPrice);
        if (Number.isFinite(minPrice)) {
          products = products.filter(product => Number(product.price) >= minPrice);
        }
      }

      if (filters.maxPrice !== undefined && filters.maxPrice !== null && filters.maxPrice !== '') {
        const maxPrice = parseFloat(filters.maxPrice);
        if (Number.isFinite(maxPrice)) {
          products = products.filter(product => Number(product.price) <= maxPrice);
        }
      }

      if (filters.q) {
        const searchTerm = String(filters.q).toLowerCase();
        products = products.filter(product => 
          product.name?.toLowerCase().includes(searchTerm) ||
          product.description?.toLowerCase().includes(searchTerm) ||
          product.subcategory?.toLowerCase().includes(searchTerm) ||
          product.fabric?.toLowerCase().includes(searchTerm) ||
          product.features?.some(feature => feature.toLowerCase().includes(searchTerm)) ||
          product.colors?.some(color => color.toLowerCase().includes(searchTerm))
        );
      }

      // Apply null-safe sorting if requested (in memory)
      if (filters.sortBy) {
        const sortOrder = filters.sortOrder === 'desc' ? 'desc' : 'asc';
        products.sort((a, b) => {
          const aVal = a[filters.sortBy];
          const bVal = b[filters.sortBy];

          if (aVal == null && bVal == null) return 0;
          if (aVal == null) return 1;
          if (bVal == null) return -1;

          if (typeof aVal === 'string' || typeof bVal === 'string') {
            const aStr = String(aVal);
            const bStr = String(bVal);
            return sortOrder === 'asc'
              ? aStr.localeCompare(bStr)
              : bStr.localeCompare(aStr);
          }
          return sortOrder === 'asc'
            ? Number(aVal) - Number(bVal)
            : Number(bVal) - Number(aVal);
        });
      } else {
        // Default sort by id
        products.sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
      }

      // Apply offset and limit AFTER filtering and sorting
      const offset = filters.offset ? Math.max(0, parseInt(filters.offset, 10) || 0) : 0;
      const limit = filters.limit ? Math.max(0, parseInt(filters.limit, 10) || 0) : 0;
      if (offset > 0 || limit > 0) {
        products = limit > 0 ? products.slice(offset, offset + limit) : products.slice(offset);
      }

      return products;
    } catch (error) {
      logger.error('Error finding products:', error);
      throw error;
    }
  }

  async update(id, updateData) {
    try {
      const db = getFirestore();
      const productRef = db.collection(this.collection).doc(id.toString());
      
      const doc = await productRef.get();
      if (!doc.exists) {
        throw new Error('Product not found');
      }

      const updatedData = {
        ...updateData,
        updatedAt: new Date()
      };

      await productRef.update(updatedData);
      logger.info(`Product updated with ID: ${id}`);
      
      const updatedDoc = await productRef.get();
      return updatedDoc.data();
    } catch (error) {
      logger.error('Error updating product:', error);
      throw error;
    }
  }

  async delete(id) {
    try {
      const db = getFirestore();
      const productRef = db.collection(this.collection).doc(id.toString());
      
      const doc = await productRef.get();
      if (!doc.exists) {
        throw new Error('Product not found');
      }

      await productRef.delete();
      logger.info(`Product deleted with ID: ${id}`);
      
      return { id, message: 'Product deleted successfully' };
    } catch (error) {
      logger.error('Error deleting product:', error);
      throw error;
    }
  }

  async findAllSimple() {
    try {
      const db = getFirestore();
      let snapshot;
      
      try {
        // Try ordered query first
        snapshot = await db.collection(this.collection)
          .orderBy('createdAt', 'desc')
          .get();
      } catch (orderError) {
        // Fallback: simple unordered query if orderBy fails (e.g. mixed types or missing index)
        logger.warn('findAllSimple orderBy failed, using unordered query:', orderError.message);
        snapshot = await db.collection(this.collection).get();
      }
      
      const products = [];
      snapshot.forEach(doc => {
        products.push(doc.data());
      });
      
      // Sort in memory as fallback — newest first based on id (higher id = newer)
      products.sort((a, b) => {
        // Try createdAt first
        const aTime = a.createdAt ? (a.createdAt.toDate ? a.createdAt.toDate().getTime() : new Date(a.createdAt).getTime()) : 0;
        const bTime = b.createdAt ? (b.createdAt.toDate ? b.createdAt.toDate().getTime() : new Date(b.createdAt).getTime()) : 0;
        if (aTime !== bTime) return bTime - aTime;
        // Fallback: sort by id descending
        return (b.id || 0) - (a.id || 0);
      });
      
      return products;
    } catch (error) {
      logger.error('Error finding all products:', error);
      throw error;
    }
  }

  async search(searchTerm) {
    try {
      return await this.findAll({ q: searchTerm });
    } catch (error) {
      logger.error('Error searching products:', error);
      throw error;
    }
  }

  async updateStock(id, stockData) {
    try {
      const db = getFirestore();
      const productRef = db.collection(this.collection).doc(id.toString());
      
      const doc = await productRef.get();
      if (!doc.exists) {
        throw new Error('Product not found');
      }

      const currentData = doc.data();
      const updatedStock = { ...currentData.stock, ...stockData };
      
      await productRef.update({
        stock: updatedStock,
        updatedAt: new Date()
      });

      logger.info(`Stock updated for product ID: ${id}`);
      
      const updatedDoc = await productRef.get();
      return updatedDoc.data();
    } catch (error) {
      logger.error('Error updating stock:', error);
      throw error;
    }
  }
}

module.exports = new Product();