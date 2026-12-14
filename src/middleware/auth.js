const { getAuth } = require('../../config/firebase');
const logger = require('../utils/logger');
const { auditLog } = require('../utils/auditLogger');

const hasLiveAdminClaim = (userRecord) => (
  userRecord?.customClaims?.admin === true ||
  userRecord?.customClaims?.isAdmin === true
);

const isLiveAdmin = async (user) => {
  if (!user?.uid) return false;
  try {
    const userRecord = await getAuth().getUser(user.uid);
    return hasLiveAdminClaim(userRecord);
  } catch (err) {
    logger.warn(`Live admin check failed for ${user.uid}: ${err.message}`);
    return false;
  }
};

const extractBearerToken = (req) => {
  const authHeader = req.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice('Bearer '.length).trim() || null;
};

const authenticateToken = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);

    if (!token) {
      logger.warn(`Authentication failed: No token provided (${req.method} ${req.originalUrl})`);
      return res.status(401).json({
        success: false,
        error: 'Access token required'
      });
    }

    const decodedToken = await getAuth().verifyIdToken(token);
    req.user = decodedToken;

    logger.debug(`Token verified for user: ${decodedToken.email} (${decodedToken.uid})`);
    return next();
  } catch (error) {
    logger.warn('Authentication error:', {
      code: error.code,
      path: req.originalUrl
    });

    let errorMessage = 'Invalid or expired token';
    if (error.code === 'auth/id-token-expired') {
      errorMessage = 'Token expired';
    } else if (error.code === 'auth/argument-error') {
      errorMessage = 'Invalid token format';
    }

    return res.status(401).json({
      success: false,
      error: errorMessage
    });
  }
};

const requireAdmin = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required'
      });
    }

    const userRecord = await getAuth().getUser(req.user.uid);
    if (!hasLiveAdminClaim(userRecord)) {
      auditLog('ADMIN_ACCESS_DENIED', {
        actor: req.user,
        ip: req.ip,
        target: `${req.method} ${req.originalUrl}`,
        outcome: 'denied'
      });
      return res.status(403).json({
        success: false,
        error: 'Admin access required'
      });
    }

    req.user.isAdmin = true;
    req.user.admin = true;
    return next();
  } catch (error) {
    logger.error('Admin check error:', error);
    return res.status(500).json({
      success: false,
      error: 'Authorization check failed'
    });
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    const token = extractBearerToken(req);
    if (token) {
      try {
        req.user = await getAuth().verifyIdToken(token);
      } catch (_err) {
        logger.debug('Optional auth: Invalid token, continuing without user');
      }
    }
    return next();
  } catch (error) {
    logger.error('Optional auth error:', error);
    return next();
  }
};

module.exports = {
  authenticateToken,
  requireAdmin,
  isAdmin: requireAdmin,
  optionalAuth,
  isLiveAdmin,
  hasLiveAdminClaim
};
