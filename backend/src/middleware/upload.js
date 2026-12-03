const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v2: cloudinary } = require('cloudinary');
const { CloudinaryStorage } = require('multer-storage-cloudinary');

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Check if Cloudinary is configured
const useCloudinary = process.env.CLOUDINARY_CLOUD_NAME && 
                      process.env.CLOUDINARY_API_KEY && 
                      process.env.CLOUDINARY_API_SECRET;

// Cloudinary storage for permanent cloud storage
const cloudinaryStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'the-future-growth',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ quality: 'auto' }],
  },
});

// Local storage fallback (for development)
const uploadDir = path.join(__dirname, '../../public/uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const localStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const fileFilter = (req, file, cb) => {
  // HEIC/HEIF: what an iPhone stores by default. The browser now re-encodes
  // to JPEG before upload, but a direct API caller may still send one.
  const allowed = ['image/jpeg', 'image/png', 'image/jpg', 'image/webp',
    'image/heic', 'image/heif'];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    // Tagged operational so errorHandler returns this message as a 400.
    // Untagged it fell through to the generic branch and the member saw
    // "Internal server error" for the entirely fixable act of picking the
    // wrong file — with nothing telling them which file to pick instead.
    const err = new Error(
      `${file.mimetype || 'That file'} is not a supported image. ` +
        'Please upload a JPG, PNG or WebP screenshot.'
    );
    err.status = 400;
    err.isOperational = true;
    cb(err, false);
  }
};

// Use Cloudinary in production, local storage in development
const storage = useCloudinary ? cloudinaryStorage : localStorage;

// Say which one, loudly. The fallback is silent and its failure mode is
// invisible until it matters: Railway gives each deploy a fresh container,
// so a payment proof written to the local filesystem survives only until the
// next deploy, and then the admin reviewing that deposit sees a broken image
// with no way to recover it. A missing or mistyped Cloudinary variable should
// be obvious in the boot log, not discovered weeks later from a support ticket.
if (useCloudinary) {
  console.log('[UPLOAD] Cloudinary configured — uploads are stored durably.');
} else {
  console.warn(
    '[UPLOAD] WARNING: Cloudinary is NOT configured (CLOUDINARY_CLOUD_NAME / ' +
      'CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET). Uploads fall back to the ' +
      'container filesystem, which is DISCARDED on every deploy — payment ' +
      'proofs will be permanently lost.'
  );
}

const upload = multer({
  storage,
  fileFilter,
  // 10MB. The old 5MB cap sat BELOW what a modern phone camera produces, so
  // files in the 5-7MB band reached the server only to be thrown out here —
  // while the same files pass Vercel's proxy fine. The client now compresses
  // to a few hundred KB, so this is only a backstop for direct API callers.
  limits: { fileSize: 10 * 1024 * 1024 },
});

// Export cloudinary for direct use if needed
module.exports = upload;
module.exports.cloudinary = cloudinary;
module.exports.useCloudinary = useCloudinary;
