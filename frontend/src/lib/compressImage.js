// compressImage — shrink a payment screenshot in the browser before upload.
// Payment proofs were failing to upload, and the file never even reached the
// server, so nothing showed in the backend logs. Measured against production:
//
//   0 - 5 MB   uploads fine
//   5 - 7 MB   reaches the server, rejected by multer's 5 MB cap
//   over ~7 MB Vercel's proxy returns 502 before the request leaves the edge
//
// A screenshot from a modern phone — and especially a PHOTO of another phone's
// screen, which is what many members actually send — routinely lands in the
// 4-12 MB band, so a large share of members simply could not deposit.
//
// Raising the server cap alone cannot fix it: the Vercel ceiling sits below
// what phones produce, and it is not configurable on a rewrite. The upload has
// to get smaller before it is sent. A UPI receipt only has to be READABLE, so
// 1600px at JPEG q0.82 keeps every digit legible while turning a 9 MB photo
// into roughly 200-400 KB — which also makes the upload finish quickly on
// mobile data, the exact condition members are usually in.
//
// Re-encoding through a canvas has a second benefit: it normalises whatever
// the phone produced (HEIC included, where the browser can decode it) into a
// JPEG the server's mimetype filter accepts.

const MAX_DIMENSION = 1600;
const JPEG_QUALITY = 0.82;

/** Decode a File into something canvas can draw, honouring EXIF orientation. */
async function decode(file) {
  // createImageBitmap applies EXIF orientation natively, so a photo taken in
  // portrait does not arrive sideways. Not everywhere, hence the fallback.
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      /* fall through to the <img> path */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('decode failed'));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Compress an image File. Never throws: if anything goes wrong the ORIGINAL
 * file is returned, so a decode failure degrades to today's behaviour rather
 * than blocking a deposit.
 *
 * @param {File} file
 * @returns {Promise<File>}
 */
export async function compressImage(file) {
  if (!file || !file.type?.startsWith('image/')) return file;

  try {
    const bitmap = await decode(file);
    const w = bitmap.width;
    const h = bitmap.height;
    if (!w || !h) return file;

    const scale = Math.min(1, MAX_DIMENSION / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);

    const ctx = canvas.getContext('2d');
    // White backdrop: a transparent PNG would otherwise flatten to black and
    // make a screenshot with transparency unreadable.
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (typeof bitmap.close === 'function') bitmap.close();

    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY)
    );
    if (!blob) return file;

    // Only keep the re-encode if it actually helped. A small, already-optimised
    // screenshot can come out larger as a JPEG.
    if (blob.size >= file.size) return file;

    const name = file.name.replace(/\.[^.]+$/, '') || 'payment';
    return new File([blob], `${name}.jpg`, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  } catch {
    return file;
  }
}

export default compressImage;
