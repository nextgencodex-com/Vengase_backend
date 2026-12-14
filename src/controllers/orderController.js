const Order = require('../models/Order');
const OrderPlacementService = require('../services/OrderPlacementService');
const { isLiveAdmin } = require('../middleware/auth');
const logger = require('../utils/logger');
const { auditLog } = require('../utils/auditLogger');
const { sendOrderConfirmationEmails } = require('../utils/emailService');

const respondError = (error, res, next) => {
  if (error?.isOperational && error.statusCode) {
    return res.status(error.statusCode).json({
      success: false,
      error: error.message
    });
  }
  if (error?.message === 'Order not found') {
    return res.status(404).json({ success: false, error: 'Order not found' });
  }
  return next(error);
};

// Create new order
const createOrder = async (req, res, next) => {
  try {
    const order = await OrderPlacementService.placeOrder({
      body: req.body,
      user: req.user
    });

    res.status(201).json({
      success: true,
      data: order,
      message: 'Order created successfully'
    });
  } catch (error) {
    if (!error?.isOperational) {
      logger.error('Error in createOrder:', error);
    }
    respondError(error, res, next);
  }
};

// Get all orders (admin only)
const getAllOrders = async (req, res, next) => {
  try {
    const filters = {
      orderStatus: req.query.orderStatus,
      paymentStatus: req.query.paymentStatus,
      limit: req.query.limit
    };

    const orders = await Order.findAll(filters);

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });
  } catch (error) {
    logger.error('Error in getAllOrders:', error);
    next(error);
  }
};

// Get order by ID
const getOrderById = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'Order not found'
      });
    }

    const callerIsAdmin = await isLiveAdmin(req.user);
    const matchesUid = Boolean(order.userId && req.user?.uid === order.userId);
    const matchesGuestEmail = Boolean(
      !order.userId &&
      req.user?.email &&
      req.user?.email_verified !== false &&
      String(order.userEmail || '').trim().toLowerCase() === String(req.user.email).trim().toLowerCase()
    );

    if (!callerIsAdmin && !matchesUid && !matchesGuestEmail) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to view this order'
      });
    }

    res.status(200).json({
      success: true,
      data: order
    });
  } catch (error) {
    logger.error('Error in getOrderById:', error);
    next(error);
  }
};

// Get user's orders
const getUserOrders = async (req, res, next) => {
  try {
    const userId = req.params.userId;
    const isSelf = req.user?.uid === userId || (req.user?.email && req.user.email === userId);
    const callerIsAdmin = isSelf ? false : await isLiveAdmin(req.user);

    if (!callerIsAdmin && !isSelf) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to view these orders'
      });
    }

    const userEmail = isSelf
      ? (req.user?.email || null)
      : (req.query?.email || null);

    const orders = await Order.findByUserId(userId, userEmail);

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders
    });
  } catch (error) {
    logger.error('Error in getUserOrders:', error);
    next(error);
  }
};

// Update order status (admin only)
const updateOrderStatus = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;

    const validStatuses = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }

    const order = await Order.updateOrderStatus(orderId, status);

    res.status(200).json({
      success: true,
      data: order,
      message: `Order status updated to ${status}`
    });
  } catch (error) {
    logger.error('Error in updateOrderStatus:', error);
    respondError(error, res, next);
  }
};

// Update payment status (admin only)
const updatePaymentStatus = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;
    const normalizedStatus = String(status || '').trim().toLowerCase();

    const validStatuses = ['pending', 'completed', 'failed', 'refunded', 'paid'];
    if (!validStatuses.includes(normalizedStatus)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }

    const order = await Order.updatePaymentStatus(orderId, normalizedStatus);

    auditLog('ORDER_PAYMENT_STATUS_UPDATED', {
      actor: req.user,
      ip: req.ip,
      target: orderId,
      details: { status: normalizedStatus }
    });

    if (normalizedStatus === 'paid' || normalizedStatus === 'completed') {
      try {
        const effectiveOrderId = order?.orderId || orderId;
        await sendOrderConfirmationEmails(effectiveOrderId);
        logger.info(`Triggered confirmation email for order ${effectiveOrderId} on payment update to ${normalizedStatus}`);
      } catch (emailErr) {
        logger.error(`Failed to send confirmation email on payment update for order ${orderId}:`, emailErr);
      }
    }

    res.status(200).json({
      success: true,
      data: order,
      message: `Payment status updated to ${normalizedStatus}`
    });
  } catch (error) {
    logger.error('Error in updatePaymentStatus:', error);
    respondError(error, res, next);
  }
};

// Get order statistics (admin only)
const getOrderStats = async (req, res, next) => {
  try {
    const stats = await Order.getStats();

    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    logger.error('Error in getOrderStats:', error);
    next(error);
  }
};

// Delete order (admin only)
const deleteOrder = async (req, res, next) => {
  try {
    const { orderId } = req.params;
    await Order.delete(orderId);
    auditLog('ORDER_DELETED', { actor: req.user, ip: req.ip, target: orderId });

    res.status(200).json({
      success: true,
      message: `Order ${orderId} deleted successfully`
    });
  } catch (error) {
    logger.error('Error in deleteOrder:', error);
    respondError(error, res, next);
  }
};

module.exports = {
  createOrder,
  getAllOrders,
  getOrderById,
  getUserOrders,
  updateOrderStatus,
  updatePaymentStatus,
  getOrderStats,
  deleteOrder
};
