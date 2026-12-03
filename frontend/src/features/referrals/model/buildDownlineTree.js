/**
 * @file Single canonical builder for the downline referral tree.
 *
 * This is the ONE place the sponsor_id -> parent/child nesting happens.
 * It replaces the three divergent copies that previously lived in
 * Referrals.jsx (buildTreeStructure), InfiniteReferralTree.jsx
 * (buildReferralTree) and the orphaned referrals.utils.js.
 */

/**
 * Normalize the /referrals/tree payload into a single { level: users[] } map.
 * Prefers the full `levels` object (levels 1..max_level, 21 since 2 Oct 2026); falls back to the legacy
 * level1/2/3 fields only if `levels` is absent.
 */
function extractLevels(apiData) {
  if (!apiData) return {};
  if (apiData.levels) return apiData.levels;
  return {
    1: apiData.level1 || [],
    2: apiData.level2 || [],
    3: apiData.level3 || [],
  };
}

/**
 * Build the downline tree from the API payload.
 *
 * @param {object} apiData - the raw /referrals/tree response body
 * @returns {{ roots: object[], nodeMap: Record<string, object> }}
 *   roots   - level-1 nodes, each with a nested `children` array
 *   nodeMap - flat id -> node lookup (every node carries `level` + `children`)
 */
export function buildDownlineTree(apiData) {
  const levels = extractLevels(apiData);
  const nodeMap = Object.create(null);

  Object.entries(levels).forEach(([levelKey, users]) => {
    const level = Number(levelKey);
    (users || []).forEach((user) => {
      nodeMap[user.id] = { ...user, level, children: [] };
    });
  });

  Object.values(levels)
    .flat()
    .forEach((user) => {
      if (user && user.sponsor_id && nodeMap[user.sponsor_id]) {
        nodeMap[user.sponsor_id].children.push(nodeMap[user.id]);
      }
    });

  const roots = (levels[1] || []).map((user) => nodeMap[user.id]).filter(Boolean);
  return { roots, nodeMap };
}

export default buildDownlineTree;
