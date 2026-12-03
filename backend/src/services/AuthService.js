const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const prisma = require('../config/database');
const config = require('../config/app');
const cacheInvalidationService = require('./CacheInvalidationService');
const demoClock = require('../utils/demoClock');
const { MEMBER_WALLET_SELECT } = require('./WalletService');

class AuthService {
  generateReferralCode() {
    const randomDigits = Math.floor(10000 + Math.random() * 90000);
    return 'TFG' + randomDigits;
  }

  async register({ full_name, email, phone, password, referral_code }) {
    const password_hash = await bcrypt.hash(password, 10);
    const userReferralCode = this.generateReferralCode();

    let sponsor_id = null;
    
    // Use provided referral code or default to admin's code
    const codeToUse = referral_code || 'TFG00001';
    const sponsor = await prisma.user.findUnique({
      where: { referral_code: codeToUse },
    });
    
    if (referral_code && !sponsor) {
      throw Object.assign(new Error('Invalid referral code'), { status: 400 });
    }
    
    if (sponsor) {
      sponsor_id = sponsor.id;
    }

    const user = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          // {} in production, so created_at stays DB-assigned exactly as the
          // comment below requires. In the demo it must be the virtual clock,
          // or a member registered live lands before the cutoff and legacy.
          ...demoClock.stamp(),
          full_name,
          email: email.toLowerCase(),
          phone,
          password_hash,
          referral_code: userReferralCode,
          sponsor_id,
        },
      });

      // No cohort stamp, deliberately
      // Registration used to decide which engine ALL of this member's future
      // investments would use, stamped here as User.cap_multiplier. That was the
      // account-level classification bug: an existing member's brand-new top-up
      // inherited "legacy" and was created with no ceiling at all.
      //
      // The policy is now selected per INVESTMENT, from that investment's own
      // funding time, and persisted on the Deposit row. Registration date
      // decides nothing, so there is nothing to stamp here — and a registration
      // is back to exactly the two writes it was before the 3X engine existed.
      // See utils/capPolicy.js. Do not reintroduce a user-level cohort flag.

      await tx.wallet.create({
        data: { user_id: newUser.id },
      });

      return newUser;
    });

    // New member joined — refresh the sponsor's upline tree/turnover caches.
    cacheInvalidationService.invalidateUplineChain(user.id).catch(() => {});

    const token = this.generateToken(user);
    return {
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        phone: user.phone,
        referral_code: user.referral_code,
        role: user.role,
        is_core_member: user.is_core_member,
      },
      token,
    };
  }

  async login({ email, password }) {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });

    if (!user) {
      throw Object.assign(new Error('Invalid credentials'), { status: 401 });
    }

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      throw Object.assign(new Error('Invalid credentials'), { status: 401 });
    }

    const token = this.generateToken(user);
    return {
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        phone: user.phone,
        referral_code: user.referral_code,
        role: user.role,
        is_core_member: user.is_core_member,
        core_member_since: user.core_member_since,
      },
      token,
    };
  }

  generateToken(user) {
    return jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      config.jwtSecret,
      { expiresIn: config.jwtExpiresIn }
    );
  }

  async getProfile(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        // Member-safe columns only: admin_principal_adjustment is admin-only.
        wallet: { select: MEMBER_WALLET_SELECT },
        sponsor: {
          select: { id: true, full_name: true, referral_code: true },
        },
      },
    });

    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    return {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      phone: user.phone,
      referral_code: user.referral_code,
      role: user.role,
      is_core_member: user.is_core_member,
      core_member_since: user.core_member_since,
      core_congratulated: user.core_congratulated,
      is_special_roi: user.is_special_roi,
      profile_picture_url: user.profile_picture_url,
      created_at: user.created_at,
      wallet: user.wallet,
      sponsor: user.sponsor,
    };
  }

  async updateProfile(userId, updates) {
    // Validate email uniqueness if email is being updated
    if (updates.email) {
      const existingUser = await prisma.user.findUnique({
        where: { email: updates.email.toLowerCase() },
      });
      
      if (existingUser && existingUser.id !== userId) {
        throw Object.assign(new Error('Email already in use'), { status: 400 });
      }
      updates.email = updates.email.toLowerCase();
    }

    // Validate phone uniqueness if phone is being updated
    if (updates.phone) {
      const existingUser = await prisma.user.findUnique({
        where: { phone: updates.phone },
      });
      
      if (existingUser && existingUser.id !== userId) {
        throw Object.assign(new Error('Phone number already in use'), { status: 400 });
      }
    }

    const user = await prisma.user.update({
      where: { id: userId },
      data: updates,
      include: {
        // Member-safe columns only: admin_principal_adjustment is admin-only.
        wallet: { select: MEMBER_WALLET_SELECT },
        sponsor: {
          select: { id: true, full_name: true, email: true, phone: true },
        },
      },
    });

    return {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      phone: user.phone,
      referral_code: user.referral_code,
      role: user.role,
      created_at: user.created_at,
      wallet: user.wallet,
      sponsor: user.sponsor,
    };
  }
}

module.exports = new AuthService();
