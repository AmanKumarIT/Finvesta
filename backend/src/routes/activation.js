const express = require('express');
const rateLimit = require('express-rate-limit');
// ipKeyGenerator normalises an IPv6 address to its /64 subnet. Without it a
// custom keyGenerator that falls back to req.ip lets an IPv6 client hop
// addresses within its own prefix and bypass the limit entirely — the library
// raises ERR_ERL_KEY_GEN_IPV6 for exactly this.
const { ipKeyGenerator } = require('express-rate-limit');
const router = express.Router();

const prisma = require('../config/database');
const { authMiddleware } = require('../middleware/auth');
const upload = require('../middleware/upload');
const activationService = require('../services/ActivationService');
const shoppingBillService = require('../services/ShoppingBillService');
const commerceLinkService = require('../services/CommerceLinkService');

// Member-facing activation endpoints. The dashboard asks /status
// unconditionally — exempt members get { gated:false, status:'NOT_APPLICABLE' }
// and the UI simply skips the card, same pattern as /cap-status.

const billUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  // One bill activates an account, and the service caps unreviewed bills at 5
  // anyway. This limit is about the UPLOAD itself: every attempt costs a
  // Cloudinary write, and a retry loop on a flaky phone connection should not
  // be able to fill the media library.
  max: 12,
  // Keyed on the MEMBER, not req.ip. This limiter runs after authMiddleware so
  // the id is available, and an IP key is wrong in both directions here:
  // members behind one mobile carrier NAT share a quota they never used, while
  // a single member's quota resets the moment their IP rotates.
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many bill uploads, please try again later' },
});

const linkTokenLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10, // a member re-trying a link a few times is fine; token farming is not
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many link attempts, please try again later' },
});

router.get('/status', authMiddleware, async (req, res, next) => {
  try {
    // Member view: an admin override reads as plain ACTIVE (no override flag).
    const state = await activationService.getMemberState(prisma, req.user.id);
    res.json(state);
  } catch (err) {
    next(err);
  }
});

// The member's own submission history — what they sent, what came back, and the
// admin's note on anything rejected.
router.get('/bills', authMiddleware, async (req, res, next) => {
  try {
    res.json({
      bills: await shoppingBillService.getMemberBills(req.user.id),
      required_amount: shoppingBillService.REQUIRED_AMOUNT.toFixed(2),
      // Published so the UI can say "you have N of 5 bills awaiting review"
      // before a member spends an upload finding out.
      max_pending_bills: shoppingBillService.MAX_PENDING_BILLS,
    });
  } catch (err) {
    next(err);
  }
});

// Upload a shopping bill. Multipart, single file under the field name `bill`.
//
// FAIL CLOSED ON STORAGE. A bill is the evidence behind an activation and
// behind a sponsor's commission. If Cloudinary is not configured the upload
// middleware silently falls back to the container filesystem, which Railway
// discards on the next deploy — so the admin would open the review queue and
// find a broken image with no way to recover it. Refusing the upload is
// recoverable; losing the evidence is not.
router.post(
  '/bill',
  authMiddleware,
  billUploadLimiter,
  (req, res, next) => {
    if (!upload.useCloudinary) {
      console.error('[BILL] Refusing upload: Cloudinary is not configured, bills would not survive a deploy.');
      return res.status(503).json({
        error: 'Bill uploads are temporarily unavailable. Please try again shortly.',
        code: 'BILL_STORAGE_UNAVAILABLE',
      });
    }
    next();
  },
  upload.single('bill'),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Please attach a photo of your shopping bill.' });
      }
      // Cloudinary puts the absolute https URL in `.path`; disk storage fills
      // only `.filename`. Same idiom as every other upload in this codebase.
      const billUrl = req.file.path || `/uploads/${req.file.filename}`;

      let bill;
      try {
        bill = await shoppingBillService.submitBill(req.user.id, {
          billUrl,
          claimedAmount: req.body.amount,
          billNumber: req.body.bill_number,
          shopName: req.body.shop_name,
          billDate: req.body.bill_date,
        });
      } catch (err) {
        // multer has already written the file to Cloudinary by the time this
        // handler runs, so a rejected bill would otherwise leave a permanent
        // orphan in the same folder as real bills and payment proofs, with no
        // row pointing at it and nothing to tell it apart later.
        if (req.file?.filename) {
          upload.cloudinary.uploader
            .destroy(req.file.filename)
            .catch((e) => console.warn(`[BILL] Orphan cleanup failed for ${req.file.filename}: ${e.message}`));
        }
        throw err;
      }

      res.status(201).json({
        bill,
        message: 'Bill uploaded. Our team will review it and your ID activates once it is approved.',
      });
    } catch (err) {
      next(err);
    }
  }
);

// Mint a single-use Store deep link. The raw token appears only in this
// response; only its hash is stored.
//
// Linking no longer affects activation (that is an admin-approved bill and
// nothing else) — it exists so a member's Store orders can still be attributed
// to them for shopping history. Without this route the whole receiving half
// (LinkToken, EcommerceLink, the commerce inbox) would be unreachable and every
// new member's orders would be receipted FAILED:no_link forever.
router.post('/link-token', authMiddleware, linkTokenLimiter, async (req, res, next) => {
  try {
    res.status(201).json(await commerceLinkService.issueToken(req.user.id));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
