const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const authService = require('../services/AuthService');
const { authMiddleware } = require('../middleware/auth');
const prisma = require('../config/database');

// Configure multer for profile picture uploads
const uploadDir = path.join(__dirname, '../../public/uploads/profiles');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    cb(null, `profile_${req.user.id}_${Date.now()}${path.extname(file.originalname)}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      cb(new Error('Only image files are allowed'));
    } else {
      cb(null, true);
    }
  }
});

// Public endpoint to look up referrer name by referral code
router.get('/lookup-referral/:code', async (req, res, next) => {
  try {
    const { code } = req.params;
    const user = await prisma.user.findUnique({
      where: { referral_code: code },
      select: { full_name: true },
    });
    if (!user) return res.status(404).json({ error: 'Referral code not found' });
    res.json({ full_name: user.full_name });
  } catch (error) {
    next(error);
  }
});

router.post('/register', async (req, res, next) => {
  try {
    const { full_name, email, phone, password, referral_code } = req.body;

    if (!full_name || !email || !phone || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const result = await authService.register({ full_name, email, phone, password, referral_code });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const result = await authService.login({ email, password });
    res.json(result);
  } catch (error) {
    // Attach client IP + masked email to failed logins so credential-stuffing
    // bursts are traceable in the logs. The production logs showed dozens of
    // bare "[WARN 401] POST /api/auth/login — Invalid credentials" lines with
    // no attribution, making abuse impossible to triage.
    if (error && error.status === 401) {
      const fwd = req.headers['x-forwarded-for'];
      const ip = (typeof fwd === 'string' ? fwd.split(',')[0].trim() : '') || req.ip || 'unknown';
      const rawEmail = String(req.body?.email || '');
      const masked = rawEmail.includes('@')
        ? `${rawEmail[0]}***@${rawEmail.split('@')[1]}`
        : '***';
      console.warn(`[AUTH] Failed login ip=${ip} email=${masked}`);
    }
    next(error);
  }
});

router.get('/profile', authMiddleware, async (req, res, next) => {
  try {
    const profile = await authService.getProfile(req.user.id);
    res.json(profile);
  } catch (error) {
    next(error);
  }
});

// Acknowledge core member congratulations (one-time)
router.post('/core-congratulated', authMiddleware, async (req, res, next) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { core_congratulated: true },
    });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.post('/change-password', authMiddleware, async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (new_password.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }
    if (current_password === new_password) {
      return res.status(400).json({ error: 'New password must be different from current password' });
    }

    const bcrypt = require('bcrypt');
    const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { password_hash: true } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const ok = await bcrypt.compare(current_password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });

    const password_hash = await bcrypt.hash(new_password, 12);
    await prisma.user.update({ where: { id: req.user.id }, data: { password_hash } });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.put('/profile', authMiddleware, async (req, res, next) => {
  try {
    const { full_name, email, phone } = req.body;
    const updates = {};

    if (full_name) updates.full_name = full_name;
    if (email) updates.email = email;
    if (phone) updates.phone = phone;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    const profile = await authService.updateProfile(req.user.id, updates);
    res.json(profile);
  } catch (error) {
    next(error);
  }
});

// Profile Picture Upload
router.post('/profile-picture', authMiddleware, upload.single('profile_picture'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Delete old profile picture if exists
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { profile_picture_url: true }
    });

    if (user?.profile_picture_url) {
      const oldPath = path.join(__dirname, '../../public', user.profile_picture_url);
      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
      }
    }

    // Save new profile picture URL to database
    const pictureUrl = `/uploads/profiles/${req.file.filename}`;
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: { profile_picture_url: pictureUrl }
    });

    // Get profile with sponsor info
    const profile = await authService.getProfile(req.user.id);
    res.json(profile);
  } catch (error) {
    // Delete uploaded file on error
    if (req.file) {
      fs.unlinkSync(req.file.path);
    }
    next(error);
  }
});

module.exports = router;
