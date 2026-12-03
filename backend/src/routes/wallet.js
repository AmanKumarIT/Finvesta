const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const walletService = require('../services/WalletService');
const prisma = require('../config/database');
const { authMiddleware } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { cloudinary, useCloudinary } = require('../middleware/upload');

// Cloudinary-based QR upload (reuses the shared upload middleware)
const qrUpload = upload;

router.get('/', authMiddleware, async (req, res, next) => {
  try {
    const wallet = await walletService.getWallet(req.user.id);
    res.json(wallet);
  } catch (error) {
    next(error);
  }
});

// Get saved UPI ID and QR
router.get('/upi', authMiddleware, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { saved_upi_id: true, upi_qr_url: true },
    });
    res.json({ upi_id: user?.saved_upi_id || '', upi_qr_url: user?.upi_qr_url || '' });
  } catch (error) {
    next(error);
  }
});

// Update saved UPI ID
router.put('/upi', authMiddleware, async (req, res, next) => {
  try {
    const { upi_id } = req.body;
    if (!upi_id || !upi_id.trim()) {
      return res.status(400).json({ error: 'UPI ID is required' });
    }
    await prisma.user.update({
      where: { id: req.user.id },
      data: { saved_upi_id: upi_id.trim() },
    });
    res.json({ upi_id: upi_id.trim() });
  } catch (error) {
    next(error);
  }
});

// Upload UPI QR code image
router.post('/upi-qr', authMiddleware, qrUpload.single('upi_qr'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Delete old QR image if exists
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { upi_qr_url: true }
    });

    // Delete old image from Cloudinary if it was cloud-stored
    if (user?.upi_qr_url && useCloudinary && user.upi_qr_url.includes('cloudinary')) {
      try {
        const publicId = user.upi_qr_url.split('/').slice(-2).join('/').split('.')[0];
        await cloudinary.uploader.destroy(publicId);
      } catch (e) { /* ignore cleanup errors */ }
    } else if (user?.upi_qr_url && !user.upi_qr_url.startsWith('http')) {
      // Clean up old local file
      const oldPath = path.join(__dirname, '../../public', user.upi_qr_url);
      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
      }
    }

    // Cloudinary returns file.path as the full URL; local returns file.filename
    const qrUrl = req.file.path || `/uploads/${req.file.filename}`;

    // Also save UPI ID if provided
    const updateData = { upi_qr_url: qrUrl };
    if (req.body.upi_id && req.body.upi_id.trim()) {
      updateData.saved_upi_id = req.body.upi_id.trim();
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: updateData,
    });

    res.json({ upi_qr_url: qrUrl, upi_id: updateData.saved_upi_id || user?.saved_upi_id || '' });
  } catch (error) {
    next(error);
  }
});

// Delete UPI QR code image
router.delete('/upi-qr', authMiddleware, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { upi_qr_url: true }
    });

    if (user?.upi_qr_url) {
      if (useCloudinary && user.upi_qr_url.includes('cloudinary')) {
        try {
          const publicId = user.upi_qr_url.split('/').slice(-2).join('/').split('.')[0];
          await cloudinary.uploader.destroy(publicId);
        } catch (e) { /* ignore cleanup errors */ }
      } else if (!user.upi_qr_url.startsWith('http')) {
        const oldPath = path.join(__dirname, '../../public', user.upi_qr_url);
        if (fs.existsSync(oldPath)) {
          fs.unlinkSync(oldPath);
        }
      }
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { upi_qr_url: null },
    });

    res.json({ message: 'UPI QR removed' });
  } catch (error) {
    next(error);
  }
});

router.get('/transactions', authMiddleware, async (req, res, next) => {
  try {
    const { type, wallet_type, page, limit } = req.query;
    const result = await walletService.getTransactions(req.user.id, {
      type,
      wallet_type,
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 20,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
