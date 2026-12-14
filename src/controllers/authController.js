const { getAuth } = require('../../config/firebase');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Order = require('../models/Order');
const logger = require('../utils/logger');

const toDateObject = (value) => {
  if (!value) return null;

  if (typeof value?.toDate === 'function') {
    return value.toDate();
  }

  if (typeof value?.seconds === 'number') {
    return new Date(value.seconds * 1000);
  }

  if (typeof value?._seconds === 'number') {
    return new Date(value._seconds * 1000);
  }

  if (value instanceof Date) {
    return value;
  }

  const parsedDate = new Date(value);
  return Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
};

const _listAllAuthUsers = async () => {
  const allUsers = [];
  let pageToken;

  do {
    const result = await getAuth().listUsers(1000, pageToken);
    allUsers.push(...result.users);
    pageToken = result.pageToken;
  } while (pageToken);

  return allUsers;
};

// @desc    Register new user (create profile after Firebase auth)
// @route   POST /api/v1/auth/register
// @access  Private (Firebase ID Token required)
const registerUser = async (req, res, next) => {
  try {
    const uid = req.user?.uid;
    const email = req.user?.email || req.body?.email;
    const { firstName, lastName, displayName, phone } = req.body;

    if (!uid || !email) {
      return res.status(400).json({
        success: false,
        error: 'Authenticated UID and email are required'
      });
    }

    // Check if user already exists
    const existingUser = await User.getByUid(uid);
    if (existingUser) {
      return res.status(400).json({
        success: false,
        error: 'User profile already exists'
      });
    }

    // Create user profile
    const userData = {
      uid,
      email,
      firstName: firstName || '',
      lastName: lastName || '',
      displayName: displayName || `${firstName || ''} ${lastName || ''}`.trim(),
      phone: phone || ''
    };

    const user = await User.create(userData);

    logger.info(`User registered: ${uid}`);

    res.status(201).json({
      success: true,
      data: {
        uid: user.uid,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        displayName: user.displayName,
        phone: user.phone
      }
    });

  } catch (error) {
    logger.error('Error in registerUser:', error);
    next(error);
  }
};

// @desc    Sign in user (check if profile exists, create if not)
// @route   POST /api/v1/auth/signin
// @access  Private (Firebase ID Token required)
const signInUser = async (req, res, next) => {
  try {
    const uid = req.user?.uid;
    const email = req.user?.email || req.body?.email;
    const { displayName, firstName, lastName, phone } = req.body;

    if (!uid || !email) {
      return res.status(400).json({
        success: false,
        error: 'Authenticated UID and email are required'
      });
    }

    // Check if user profile exists
    let user = await User.getByUid(uid);

    if (user && user.isActive === false) {
      return res.status(403).json({
        success: false,
        error: 'Account has been deactivated'
      });
    }
    
    if (!user) {
      // Create basic profile if it doesn't exist
      const userData = {
        uid,
        email,
        displayName: displayName || req.user?.name || email.split('@')[0],
        firstName: firstName || '',
        lastName: lastName || '',
        phone: phone || ''
      };
      
      user = await User.create(userData);
      logger.info(`User profile created on sign in: ${uid}`);
    }

    res.status(200).json({
      success: true,
      data: {
        uid: user.uid,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        displayName: user.displayName,
        phone: user.phone,
        cart: user.cart || [],
        wishlist: user.wishlist || []
      }
    });

  } catch (error) {
    logger.error('Error in signInUser:', error);
    next(error);
  }
};

// @desc    Update user profile
// @route   PUT /api/v1/auth/profile
// @access  Private
const updateProfile = async (req, res, next) => {
  try {
    const { firstName, lastName, displayName, phone, preferences } = req.body;
    const uid = req.user.uid;

    const updateData = {};
    if (firstName !== undefined) updateData.firstName = firstName;
    if (lastName !== undefined) updateData.lastName = lastName;
    if (displayName !== undefined) updateData.displayName = displayName;
    if (phone !== undefined) updateData.phone = phone;
    if (preferences !== undefined) updateData.preferences = preferences;
    
    // If displayName is not provided but firstName/lastName are, merge with existing profile names
    if (!displayName && (firstName !== undefined || lastName !== undefined)) {
      const existingUser = await User.getByUid(uid);
      const mergedFirst = firstName !== undefined ? firstName : (existingUser?.firstName || '');
      const mergedLast = lastName !== undefined ? lastName : (existingUser?.lastName || '');
      const combined = `${mergedFirst} ${mergedLast}`.trim();
      if (combined) {
        updateData.displayName = combined;
      }
    }

    const updatedUser = await User.update(uid, updateData);

    res.status(200).json({
      success: true,
      data: updatedUser
    });

  } catch (error) {
    logger.error('Error in updateProfile:', error);
    next(error);
  }
};

// @desc    Sync cart with database
// @route   POST /api/v1/auth/sync-cart
// @access  Private
const syncCart = async (req, res, next) => {
  try {
    const { cart } = req.body;
    const uid = req.user.uid;

    await User.updateCart(uid, cart || []);

    res.status(200).json({
      success: true,
      message: 'Cart synced successfully'
    });

  } catch (error) {
    logger.error('Error in syncCart:', error);
    next(error);
  }
};

// @desc    Sync wishlist with database
// @route   POST /api/v1/auth/sync-wishlist
// @access  Private
const syncWishlist = async (req, res, next) => {
  try {
    const { wishlist } = req.body;
    const uid = req.user.uid;

    await User.updateWishlist(uid, wishlist || []);

    res.status(200).json({
      success: true,
      message: 'Wishlist synced successfully'
    });

  } catch (error) {
    logger.error('Error in syncWishlist:', error);
    next(error);
  }
};

// @desc    Add item to cart
// @route   POST /api/v1/auth/cart/add
// @access  Private
const addToCart = async (req, res, next) => {
  try {
    const { product, size, quantity } = req.body;
    const uid = req.user.uid;

    if (!product || product.id === undefined || product.id === null || product.id === '' || !size) {
      return res.status(400).json({
        success: false,
        error: 'Product with valid id and size are required'
      });
    }

    const parsedQty = quantity === undefined ? 1 : Number(quantity);
    if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 100) {
      return res.status(400).json({
        success: false,
        error: 'Quantity must be a positive integer between 1 and 100'
      });
    }

    const cartItem = {
      ...product,
      size,
      quantity: parsedQty
    };

    const updatedCart = await User.addToCart(uid, cartItem);

    res.status(200).json({
      success: true,
      data: {
        cart: updatedCart
      }
    });

  } catch (error) {
    logger.error('Error in addToCart:', error);
    next(error);
  }
};

// @desc    Toggle wishlist item
// @route   POST /api/v1/auth/wishlist/toggle
// @access  Private
const toggleWishlist = async (req, res, next) => {
  try {
    const { productId } = req.body;
    const uid = req.user.uid;

    if (!productId) {
      return res.status(400).json({
        success: false,
        error: 'Product ID is required'
      });
    }

    const updatedWishlist = await User.toggleWishlist(uid, productId);

    res.status(200).json({
      success: true,
      data: {
        wishlist: updatedWishlist
      }
    });

  } catch (error) {
    logger.error('Error in toggleWishlist:', error);
    next(error);
  }
};

// @desc    Create admin user
// @route   POST /api/v1/auth/create-admin
// @access  Private (Super Admin)
const createAdmin = async (req, res, next) => {
  try {
    const { email, password, displayName } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Email and password are required'
      });
    }

    // Create user
    const userRecord = await getAuth().createUser({
      email,
      password,
      displayName,
      emailVerified: true
    });

    // Set admin custom claims
    await getAuth().setCustomUserClaims(userRecord.uid, { admin: true, role: 'admin' });

    try {
      await Admin.create({
        uid: userRecord.uid,
        email: userRecord.email,
        displayName: userRecord.displayName || 'Admin User',
        emailVerified: userRecord.emailVerified
      });
    } catch (adminDocErr) {
      logger.warn(`Failed to create Firestore admin profile for ${userRecord.uid}:`, adminDocErr.message);
    }

    logger.info(`Admin user created: ${userRecord.uid}`);

    res.status(201).json({
      success: true,
      data: {
        uid: userRecord.uid,
        email: userRecord.email,
        displayName: userRecord.displayName,
        admin: true
      }
    });

  } catch (error) {
    logger.error('Error in createAdmin:', error);
    if (error.code === 'auth/email-already-exists') {
      return res.status(400).json({
        success: false,
        error: 'Email already exists'
      });
    }
    next(error);
  }
};

// @desc    Verify admin token
// @route   GET /api/v1/auth/verify-admin
// @access  Private
const verifyAdmin = async (req, res, next) => {
  try {
    const user = req.user;
    const userRecord = await getAuth().getUser(user.uid);
    const hasAdminClaim = userRecord.customClaims?.admin === true || userRecord.customClaims?.isAdmin === true;

    if (!hasAdminClaim) {
      return res.status(403).json({
        success: false,
        error: 'Admin access required'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        uid: user.uid,
        email: user.email,
        admin: true
      }
    });

  } catch (error) {
    logger.error('Error in verifyAdmin:', error);
    next(error);
  }
};

// @desc    Get user profile
// @route   GET /api/v1/auth/profile
// @access  Private
const getProfile = async (req, res, next) => {
  try {
    const uid = req.user.uid;

    // Get full user profile from database
    const userProfile = await User.getByUid(uid);
    
    if (!userProfile) {
      return res.status(404).json({
        success: false,
        error: 'User profile not found'
      });
    }

    res.status(200).json({
      success: true,
      data: userProfile
    });

  } catch (error) {
    logger.error('Error in getProfile:', error);
    next(error);
  }
};

// @desc    Revoke admin access
// @route   POST /api/v1/auth/revoke-admin
// @access  Private (Super Admin)
const revokeAdmin = async (req, res, next) => {
  try {
    const { uid } = req.body;

    if (!uid) {
      return res.status(400).json({
        success: false,
        error: 'User ID is required'
      });
    }

    // Remove admin custom claims and sync Firestore admins collection
    await getAuth().setCustomUserClaims(uid, { admin: false, isAdmin: false, role: 'user' });
    try {
      await Admin.delete(uid);
    } catch (adminDocErr) {
      if (adminDocErr.message !== 'Admin not found in database') {
        logger.warn(`Failed to remove Firestore admin doc for ${uid}:`, adminDocErr.message);
      }
    }

    logger.info(`Admin access revoked for user: ${uid}`);

    res.status(200).json({
      success: true,
      message: 'Admin access revoked successfully'
    });

  } catch (error) {
    logger.error('Error in revokeAdmin:', error);
    if (error.code === 'auth/user-not-found') {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }
    next(error);
  }
};

// @desc    Get all users (admin only)
// @route   GET /api/v1/auth/users
// @access  Private (Admin)
const getAllUsers = async (req, res, next) => {
  try {
    const [users, admins, orders] = await Promise.all([
      User.getAll(),
      Admin.findAll(),
      Order.findAll()
    ]);

    const orderSummaryByUser = new Map();
    orders.forEach((order) => {
      const userIdKey = order.userId || null;
      const userEmailKey = order.userEmail ? String(order.userEmail).trim().toLowerCase() : null;
      const orderTotal = Number(order.totalAmount ?? order.total ?? order.grandTotal ?? 0);
      const paymentStatus = String(order.paymentStatus || '').trim().toLowerCase();
      const isPaidOrder = paymentStatus === 'paid' || paymentStatus === 'completed';

      if (!userIdKey && !userEmailKey) return;

      const keys = [userIdKey, userEmailKey].filter(Boolean);
      keys.forEach((key) => {
        const existing = orderSummaryByUser.get(key) || {
          orderCount: 0,
          totalSpent: 0
        };

        existing.orderCount += 1;
        if (isPaidOrder) {
          existing.totalSpent += orderTotal;
        }
        orderSummaryByUser.set(key, existing);
      });
    });

    const mergedProfiles = new Map();

    users.forEach((profile) => {
      const uid = profile?.uid || profile?.id;
      if (uid) {
        mergedProfiles.set(uid, {
          ...profile,
          uid,
          role: 'customer',
          source: 'user'
        });
      }
    });

    admins.forEach((admin) => {
      const adminUid = admin.uid || admin.id;
      const normalizedEmail = String(admin.email || '').trim().toLowerCase();
      
      let existing = null;
      if (adminUid && mergedProfiles.has(adminUid)) {
        existing = mergedProfiles.get(adminUid);
      } else if (normalizedEmail) {
        for (const val of mergedProfiles.values()) {
          if (String(val.email || '').trim().toLowerCase() === normalizedEmail) {
            existing = val;
            break;
          }
        }
      }

      const merged = {
        ...(existing || {}),
        uid: adminUid || existing?.uid || normalizedEmail,
        email: admin.email || existing?.email,
        displayName: admin.displayName || existing?.displayName || admin.email?.split('@')[0] || 'Admin',
        firstName: admin.firstName || existing?.firstName || '',
        lastName: admin.lastName || existing?.lastName || '',
        createdAt: admin.createdAt || existing?.createdAt,
        updatedAt: admin.updatedAt || existing?.updatedAt,
        isActive: admin.status !== 'inactive',
        role: 'admin',
        status: admin.status || existing?.status || 'active',
        source: 'admin'
      };

      const key = adminUid || existing?.uid || normalizedEmail;
      if (key) {
        mergedProfiles.set(key, merged);
      }
    });

    const adminUsers = Array.from(mergedProfiles.values()).filter((profile) => profile?.uid || profile?.email);

    const enrichedUsers = adminUsers.map((profile) => {
      const emailKey = String(profile.email || '').trim().toLowerCase();
      const userUid = profile.uid || profile.id || emailKey;
      const orderSummary = orderSummaryByUser.get(userUid)
        || orderSummaryByUser.get(emailKey)
        || {
          orderCount: Number(profile.orderCount || 0),
          totalSpent: Number(profile.totalSpent || 0)
        };

      const createdAtDate = toDateObject(profile.createdAt)
        || toDateObject(profile.updatedAt)
        || new Date();

      const isAdmin = profile.role === 'admin';

      return {
        uid: userUid,
        email: profile.email,
        displayName: profile.displayName || `${profile.firstName || ''} ${profile.lastName || ''}`.trim() || profile.email?.split('@')[0] || 'User',
        firstName: profile.firstName || '',
        lastName: profile.lastName || '',
        role: isAdmin ? 'admin' : 'customer',
        emailVerified: true,
        disabled: profile.isActive === false,
        createdAt: createdAtDate.toISOString(),
        joinDate: createdAtDate.toISOString(),
        lastSignIn: null,
        status: profile.isActive === false ? 'inactive' : 'active',
        orderCount: Number(orderSummary.orderCount || 0),
        totalSpent: Number(orderSummary.totalSpent || 0),
        customClaims: { admin: isAdmin }
      };
    });

    logger.info(`Admin retrieved ${enrichedUsers.length} users`);

    res.status(200).json({
      success: true,
      count: enrichedUsers.length,
      data: enrichedUsers
    });

  } catch (error) {
    logger.error('Error in getAllUsers:', error);
    next(error);
  }
};

// @desc    Delete user (admin only)
// @route   DELETE /api/v1/auth/users/:uid
// @access  Private (Admin)
const deleteUser = async (req, res, next) => {
  try {
    const { uid } = req.params;

    if (!uid) {
      return res.status(400).json({
        success: false,
        error: 'User ID is required'
      });
    }

    // Soft delete the user in database
    await User.delete(uid);
    
    // Optionally, you can also disable the user in Firebase Auth
    // await getAuth().updateUser(uid, { disabled: true });

    logger.info(`User deleted: ${uid}`);

    res.status(200).json({
      success: true,
      message: 'User deleted successfully'
    });

  } catch (error) {
    logger.error('Error in deleteUser:', error);
    if (error.code === 'auth/user-not-found') {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }
    next(error);
  }
};

module.exports = {
  registerUser,
  signInUser,
  updateProfile,
  syncCart,
  syncWishlist,
  addToCart,
  toggleWishlist,
  createAdmin,
  verifyAdmin,
  getProfile,
  revokeAdmin,
  getAllUsers,
  deleteUser
};