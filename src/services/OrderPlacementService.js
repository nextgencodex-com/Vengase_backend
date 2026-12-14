const Order = require('../models/Order');
const PromoCode = require('../models/PromoCode');
const Product = require('../models/Product');
const logger = require('../utils/logger');
const { sendOrderConfirmationEmails } = require('../utils/emailService');
const { markCartRecovered } = require('./abandonedCartService');
const { BadRequestError } = require('../utils/AppError');

const STANDARD_SHIPPING_FEE = Number(process.env.STANDARD_SHIPPING_FEE || 399);
const FREE_SHIPPING_THRESHOLD = Number(process.env.FREE_SHIPPING_THRESHOLD || 10000);

/**
 * Resolve the authoritative unit price of a product from Firestore.
 */
const resolveAuthoritativeUnitPrice = (product) => {
  const basePrice = Number(product.price);
  if (!Number.isFinite(basePrice) || basePrice < 0) {
    throw new BadRequestError(`Invalid catalog price for product ${product.id || product.name}`);
  }

  const explicitDiscounted = product.discountedPrice ?? product.discountPrice;
  if (explicitDiscounted !== undefined && explicitDiscounted !== null && explicitDiscounted !== '') {
    const disc = Number(explicitDiscounted);
    if (Number.isFinite(disc) && disc >= 0 && disc < basePrice) {
      return Math.round(disc * 100) / 100;
    }
  }

  const pct = Number(product.discountPercentage);
  if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
    return Math.round(basePrice * (1 - pct / 100) * 100) / 100;
  }

  return Math.round(basePrice * 100) / 100;
};

class OrderPlacementService {
  async validateAndPriceItems(rawItems) {
    const items = Array.isArray(rawItems) ? rawItems : [];
    const verifiedItems = [];
    let computedSubtotal = 0;

    for (const item of items) {
      const productId = item?.productId;
      const quantity = Math.floor(Number(item?.quantity));

      if (!productId || !Number.isFinite(quantity) || quantity < 1 || quantity > 100) {
        throw new BadRequestError('Invalid product ID or item quantity');
      }

      const catalogProduct = await Product.findById(productId);
      if (!catalogProduct) {
        throw new BadRequestError(`Product not found: ${productId}`);
      }

      if (catalogProduct.status === 'outofstock' || catalogProduct.status === 'discontinued') {
        throw new BadRequestError(`Product is currently unavailable: ${catalogProduct.name}`);
      }

      const stockMap = catalogProduct.stock && typeof catalogProduct.stock === 'object' ? catalogProduct.stock : null;
      if (stockMap && Object.keys(stockMap).length > 0 && item.size) {
        const availableForSize = Number(stockMap[item.size] ?? 0);
        if (!Number.isFinite(availableForSize) || availableForSize < quantity) {
          throw new BadRequestError(`Insufficient stock for ${catalogProduct.name} (Size ${item.size})`);
        }
      }

      const authoritativePrice = resolveAuthoritativeUnitPrice(catalogProduct);
      computedSubtotal += authoritativePrice * quantity;

      verifiedItems.push({
        productId: catalogProduct.id ?? productId,
        name: catalogProduct.name || item.name,
        price: authoritativePrice,
        quantity,
        size: item.size || '',
        color: item.color || '',
        img: catalogProduct.img ||
          catalogProduct.imagePath ||
          catalogProduct.image ||
          (Array.isArray(catalogProduct.images) ? catalogProduct.images[0] : '') ||
          (item.img && String(item.img).trim().toLowerCase() !== 'n/a' ? item.img : '') ||
          '',
        _stockSnapshot: stockMap
      });
    }

    return {
      verifiedItems,
      subtotalAmount: Math.round(computedSubtotal * 100) / 100
    };
  }

  async decrementInventory(verifiedItems) {
    const stockUpdatesByProduct = new Map();
    for (const item of verifiedItems) {
      if (item._stockSnapshot && item.size && Object.prototype.hasOwnProperty.call(item._stockSnapshot, item.size)) {
        const key = String(item.productId);
        const currentStock = stockUpdatesByProduct.get(key) || {
          productId: item.productId,
          stock: { ...item._stockSnapshot }
        };
        currentStock.stock[item.size] = Math.max(0, Number(currentStock.stock[item.size] || 0) - item.quantity);
        stockUpdatesByProduct.set(key, currentStock);
      }
    }

    for (const { productId: pid, stock: updatedStock } of stockUpdatesByProduct.values()) {
      try {
        await Product.updateStock(pid, updatedStock);
      } catch (stockErr) {
        logger.error(`Failed to decrement stock for product ${pid}:`, stockErr);
      }
    }
  }

  async placeOrder({ body, user }) {
    const normalizedPaymentMethod = String(body.paymentMethod || '').trim().toLowerCase();
    const requestedPromoCode = String(body.promoCode || '').trim();

    const { verifiedItems, subtotalAmount } = await this.validateAndPriceItems(body.items);

    const requestedShipping = Number(body.shippingAmount);
    const qualifiesForFreeShipping = subtotalAmount >= FREE_SHIPPING_THRESHOLD;
    const shippingAmount = qualifiesForFreeShipping
      ? 0
      : Number.isFinite(requestedShipping) && requestedShipping >= STANDARD_SHIPPING_FEE
        ? Math.round(requestedShipping * 100) / 100
        : STANDARD_SHIPPING_FEE;

    let promoCode = null;
    let promoCodeId = null;
    let discountAmount = 0;
    let finalTotalAmount = Math.round((subtotalAmount + shippingAmount) * 100) / 100;

    if (requestedPromoCode) {
      const promoResult = await PromoCode.validateCode(requestedPromoCode, subtotalAmount);
      if (!promoResult.valid) {
        throw new BadRequestError(promoResult.message);
      }

      promoCode = promoResult.promo.code;
      promoCodeId = promoResult.promo.id;
      discountAmount = Number(promoResult.discountAmount || 0);
      finalTotalAmount = Math.max(0, Math.round((Number(promoResult.finalAmount || 0) + shippingAmount) * 100) / 100);

      try {
        await PromoCode.incrementUsage(promoCodeId);
      } catch (promoError) {
        throw new BadRequestError(promoError.message || 'Promo code usage limit reached');
      }
    }

    logger.info(
      `Create order request received. paymentMethod(raw='${body.paymentMethod || ''}', normalized='${normalizedPaymentMethod || ''}'), userEmail='${body.userEmail || ''}', serverTotal=${finalTotalAmount}`
    );

    const sanitizedItems = verifiedItems.map(({ _stockSnapshot, ...rest }) => rest);
    const orderData = {
      userId: user?.uid || null,
      userEmail: body.userEmail,
      userName: body.userName,
      items: sanitizedItems,
      subtotalAmount,
      shippingAmount,
      discountAmount,
      promoCode,
      promoCodeId,
      totalAmount: finalTotalAmount,
      shippingAddress: body.shippingAddress,
      phone: body.phone,
      paymentMethod: normalizedPaymentMethod || body.paymentMethod,
      notes: body.notes
    };

    let order;
    try {
      order = await Order.create(orderData);
    } catch (createErr) {
      if (promoCodeId && typeof PromoCode.decrementUsage === 'function') {
        try {
          await PromoCode.decrementUsage(promoCodeId);
        } catch (rollbackErr) {
          logger.error(`Failed to roll back promo usage for ${promoCodeId}:`, rollbackErr);
        }
      }
      throw createErr;
    }

    await this.decrementInventory(verifiedItems);

    if (normalizedPaymentMethod === 'cod' || normalizedPaymentMethod === 'cash_on_delivery') {
      await markCartRecovered(body.userEmail);
      const codOrderId = order.orderId || order.id;
      logger.info(`COD order detected. Triggering confirmation emails for order ${codOrderId}.`);
      try {
        await sendOrderConfirmationEmails(codOrderId);
      } catch (err) {
        logger.error(`COD email send failed for order ${codOrderId}: ${err?.message || err}`);
      }
    } else {
      logger.info(
        `Order ${order.orderId} created with payment method '${orderData.paymentMethod}'. Email will be sent after payment confirmation.`
      );
    }

    return order;
  }
}

module.exports = new OrderPlacementService();
module.exports.OrderPlacementService = OrderPlacementService;
module.exports.resolveAuthoritativeUnitPrice = resolveAuthoritativeUnitPrice;
