const { getAuth } = require('../../config/firebase');
const Admin = require('../models/Admin');
const logger = require('../utils/logger');
const { BadRequestError, NotFoundError } = require('../utils/AppError');
const { hasLiveAdminClaim } = require('../middleware/auth');

const mapFirebaseAuthError = (error) => {
  if (error?.code === 'auth/email-already-exists') {
    return new BadRequestError('Email already exists', { code: error.code });
  }
  if (error?.code === 'auth/invalid-email') {
    return new BadRequestError('Invalid email address', { code: error.code });
  }
  if (error?.code === 'auth/weak-password') {
    return new BadRequestError('Password should be at least 6 characters', { code: error.code });
  }
  if (error?.code === 'auth/user-not-found') {
    return new NotFoundError('User not found', { code: error.code });
  }
  return error;
};

class AdminDirectory {
  async createAdminUser({ email, password, displayName }) {
    if (!email || !password) {
      throw new BadRequestError('Email and password are required');
    }

    try {
      const userRecord = await getAuth().createUser({
        email,
        password,
        displayName: displayName || 'Admin User',
        emailVerified: true
      });

      await getAuth().setCustomUserClaims(userRecord.uid, {
        admin: true,
        role: 'admin',
        createdAt: new Date().toISOString()
      });

      let profile = null;
      try {
        profile = await Admin.create({
          uid: userRecord.uid,
          email: userRecord.email,
          displayName: userRecord.displayName || 'Admin User',
          emailVerified: userRecord.emailVerified
        });
      } catch (docErr) {
        logger.warn(`Failed to create Firestore admin profile for ${userRecord.uid}: ${docErr.message}`);
      }

      logger.info(`Admin user created: ${email} (${userRecord.uid})`);
      return {
        uid: userRecord.uid,
        email: userRecord.email,
        displayName: userRecord.displayName,
        admin: true,
        profile
      };
    } catch (error) {
      throw mapFirebaseAuthError(error);
    }
  }

  async promoteUserToAdmin({ uid, email }) {
    if (!uid && !email) {
      throw new BadRequestError('User UID or email is required');
    }

    try {
      const userRecord = uid
        ? await getAuth().getUser(uid)
        : await getAuth().getUserByEmail(email);

      await getAuth().setCustomUserClaims(userRecord.uid, {
        admin: true,
        role: 'admin',
        promotedAt: new Date().toISOString()
      });

      let profile = null;
      try {
        profile = await Admin.findByUid(userRecord.uid);
        if (!profile) {
          profile = await Admin.create({
            uid: userRecord.uid,
            email: userRecord.email,
            displayName: userRecord.displayName || 'Admin User',
            emailVerified: userRecord.emailVerified
          });
        } else {
          profile = await Admin.update(userRecord.uid, {
            status: 'active',
            role: 'admin'
          });
        }
      } catch (docErr) {
        logger.error('Error syncing admin profile on promotion:', docErr);
      }

      logger.info(`User promoted to admin: ${userRecord.email} (${userRecord.uid})`);
      return {
        uid: userRecord.uid,
        email: userRecord.email,
        displayName: userRecord.displayName,
        admin: true,
        profile
      };
    } catch (error) {
      throw mapFirebaseAuthError(error);
    }
  }

  async listAdmins() {
    const adminUsers = [];
    let pageToken;

    do {
      const listUsersResult = await getAuth().listUsers(1000, pageToken);
      for (const userRecord of listUsersResult.users) {
        if (hasLiveAdminClaim(userRecord)) {
          adminUsers.push({
            uid: userRecord.uid,
            email: userRecord.email,
            displayName: userRecord.displayName,
            emailVerified: userRecord.emailVerified,
            disabled: userRecord.disabled,
            createdAt: userRecord.metadata?.creationTime,
            lastSignIn: userRecord.metadata?.lastSignInTime,
            customClaims: userRecord.customClaims
          });
        }
      }
      pageToken = listUsersResult.pageToken;
    } while (pageToken);

    return adminUsers;
  }

  async revokeAdmin(uid, { verifyUserExists = true } = {}) {
    if (!uid) {
      throw new BadRequestError('User UID is required');
    }

    try {
      const userRecord = verifyUserExists ? await getAuth().getUser(uid) : { uid, email: null };

      await getAuth().setCustomUserClaims(uid, {
        admin: false,
        isAdmin: false,
        role: 'user',
        demotedAt: new Date().toISOString()
      });

      try {
        await Admin.delete(uid);
      } catch (dbErr) {
        if (dbErr.message !== 'Admin not found in database') {
          logger.warn(`Failed to remove Firestore admin doc for ${uid}: ${dbErr.message}`);
        }
      }

      logger.info(`Admin privileges removed: ${userRecord.email || uid} (${uid})`);
      return {
        uid: userRecord.uid,
        email: userRecord.email,
        admin: false
      };
    } catch (error) {
      throw mapFirebaseAuthError(error);
    }
  }

  async verifyAdminClaim(uid) {
    const userRecord = await getAuth().getUser(uid);
    return hasLiveAdminClaim(userRecord);
  }
}

module.exports = new AdminDirectory();
