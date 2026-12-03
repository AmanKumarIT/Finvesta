const prisma = require('../config/database');

const IST_OFFSET_MINUTES = 330;

function todayIST() {
  const now = new Date();
  const istMs = now.getTime() + (IST_OFFSET_MINUTES * 60 * 1000) + (now.getTimezoneOffset() * 60 * 1000);
  return new Date(istMs).toISOString().slice(0, 10);
}

class PromotionService {
  async getTodayForUser(userId) {
    const now = new Date();
    const today = todayIST();

    const promo = await prisma.promotion.findFirst({
      where: {
        is_active: true,
        starts_at: { lte: now },
        OR: [{ ends_at: null }, { ends_at: { gte: now } }],
        views: {
          none: {
            user_id: userId,
            OR: [{ hidden_forever: true }, { last_seen_date: today }],
          },
        },
      },
      orderBy: [{ priority: 'desc' }, { created_at: 'desc' }],
    });

    return promo;
  }

  async dismissForToday(userId, promotionId) {
    return prisma.promotionView.upsert({
      where: { user_id_promotion_id: { user_id: userId, promotion_id: promotionId } },
      create: { user_id: userId, promotion_id: promotionId, last_seen_date: todayIST(), hidden_forever: false },
      update: { last_seen_date: todayIST() },
    });
  }

  async hideForever(userId, promotionId) {
    return prisma.promotionView.upsert({
      where: { user_id_promotion_id: { user_id: userId, promotion_id: promotionId } },
      create: { user_id: userId, promotion_id: promotionId, last_seen_date: todayIST(), hidden_forever: true },
      update: { hidden_forever: true, last_seen_date: todayIST() },
    });
  }

  async list({ includeInactive = false } = {}) {
    return prisma.promotion.findMany({
      where: includeInactive ? {} : { is_active: true },
      orderBy: [{ priority: 'desc' }, { created_at: 'desc' }],
      include: { _count: { select: { views: true } } },
    });
  }

  async getById(id) {
    return prisma.promotion.findUnique({
      where: { id },
      include: { _count: { select: { views: true } } },
    });
  }

  async create(data) {
    return prisma.promotion.create({
      data: {
        title: data.title,
        description: data.description || null,
        image_url: data.image_url,
        link_url: data.link_url || null,
        cta_text: data.cta_text || null,
        is_active: data.is_active !== false,
        priority: Number.isInteger(data.priority) ? data.priority : 0,
        starts_at: data.starts_at ? new Date(data.starts_at) : new Date(),
        ends_at: data.ends_at ? new Date(data.ends_at) : null,
      },
    });
  }

  async update(id, data) {
    const updateData = {};
    if (data.title !== undefined) updateData.title = data.title;
    if (data.description !== undefined) updateData.description = data.description || null;
    if (data.image_url !== undefined) updateData.image_url = data.image_url;
    if (data.link_url !== undefined) updateData.link_url = data.link_url || null;
    if (data.cta_text !== undefined) updateData.cta_text = data.cta_text || null;
    if (data.is_active !== undefined) updateData.is_active = Boolean(data.is_active);
    if (data.priority !== undefined) updateData.priority = Number(data.priority) || 0;
    if (data.starts_at !== undefined) updateData.starts_at = data.starts_at ? new Date(data.starts_at) : new Date();
    if (data.ends_at !== undefined) updateData.ends_at = data.ends_at ? new Date(data.ends_at) : null;

    return prisma.promotion.update({ where: { id }, data: updateData });
  }

  async remove(id) {
    return prisma.promotion.delete({ where: { id } });
  }

  async resetViews(id) {
    return prisma.promotionView.deleteMany({ where: { promotion_id: id } });
  }
}

module.exports = new PromotionService();
