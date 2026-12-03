const prisma = require('../config/database');

// Read on every cached reporting request so grants made by another worker
// invalidate visibility too. Never cache this revision in process memory.
module.exports = async function reportingRevision() {
  // Count append-only audit events rather than taking the newest timestamp:
  // concurrent transactions can commit in a different order from their start.
  return prisma.activationEvent.count({
    where: { kind: { in: ['LEGACY_ROI_ON', 'LEGACY_ROI_OFF'] } },
  });
};
