const Admin = require('../models/Admin');
const AdminDirectory = require('../services/AdminDirectory');
const logger = require('../utils/logger');

const respondError = (error, res, next) => {
  if (error?.isOperational && error.statusCode) {
    return res.status(error.statusCode).json({
      success: false,
      error: error.message
    });
  }
  return next(error);
};

// @desc    Create admin user
// @route   POST /api/v1/admin/create-admin
// @access  Private (Admin only)
const createAdmin = async (req, res, next) => {
  try {
    const created = await AdminDirectory.createAdminUser(req.body || {});
    res.status(201).json({
      success: true,
      data: {
        ...created,
        message: 'Admin user created successfully'
      }
    });
  } catch (error) {
    logger.error('Error creating admin user:', error);
    respondError(error, res, next);
  }
};

// @desc    Make existing user admin
// @route   POST /api/v1/admin/make-admin
// @access  Private (Admin only)
const makeAdmin = async (req, res, next) => {
  try {
    const promoted = await AdminDirectory.promoteUserToAdmin(req.body || {});
    res.status(200).json({
      success: true,
      data: {
        ...promoted,
        message: 'User promoted to admin successfully'
      }
    });
  } catch (error) {
    logger.error('Error making user admin:', error);
    respondError(error, res, next);
  }
};

// @desc    List all admin users
// @route   GET /api/v1/admin/list
// @access  Private (Admin only)
const listAdmins = async (req, res, next) => {
  try {
    const admins = await AdminDirectory.listAdmins();
    res.status(200).json({
      success: true,
      data: {
        admins,
        count: admins.length
      }
    });
  } catch (error) {
    logger.error('Error listing admin users:', error);
    next(error);
  }
};

// @desc    Remove admin privileges
// @route   POST /api/v1/admin/remove-admin
// @access  Private (Admin only)
const removeAdmin = async (req, res, next) => {
  try {
    const demoted = await AdminDirectory.revokeAdmin(req.body?.uid, { verifyUserExists: true });
    res.status(200).json({
      success: true,
      data: {
        ...demoted,
        message: 'Admin privileges removed successfully'
      }
    });
  } catch (error) {
    logger.error('Error removing admin privileges:', error);
    respondError(error, res, next);
  }
};

// @desc    Verify admin token and get user info
// @route   GET /api/v1/admin/verify
// @access  Private (Admin only)
const verifyAdmin = async (req, res, next) => {
  try {
    let adminProfile = null;

    try {
      await Admin.updateLastLogin(req.user.uid);
    } catch (error) {
      logger.warn('Could not update last login:', error.message);
    }

    try {
      adminProfile = await Admin.findByUid(req.user.uid);
      if (!adminProfile) {
        adminProfile = await Admin.create({
          uid: req.user.uid,
          email: req.user.email,
          displayName: req.user.name || req.user.email.split('@')[0],
          emailVerified: req.user.email_verified || false
        });
        logger.info(`Created admin profile for: ${req.user.email}`);
      }
    } catch (error) {
      logger.warn('Could not get/create admin profile:', error.message);
    }

    res.status(200).json({
      success: true,
      data: {
        uid: req.user.uid,
        email: req.user.email,
        admin: true,
        role: req.user.role || 'admin',
        profile: adminProfile,
        verified: true,
        message: 'Admin verified successfully'
      }
    });
  } catch (error) {
    logger.error('Error verifying admin:', error);
    next(error);
  }
};

// @desc    Get admin statistics
// @route   GET /api/v1/admin/stats
// @access  Private (Admin only)
const getAdminStats = async (req, res, next) => {
  try {
    const stats = await Admin.getAdminStats();
    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    logger.error('Error getting admin stats:', error);
    next(error);
  }
};

module.exports = {
  createAdmin,
  makeAdmin,
  listAdmins,
  removeAdmin,
  verifyAdmin,
  getAdminStats
};
