/**
 * @file Network analytics engine.
 *
 * Pure functions that turn the raw downline tree + team turnover into the
 * conclusions a user actually wants: how healthy is my network, which legs
 * carry it, who went inactive, what am I leaving on the table, and what's the
 * one move that unlocks the most. No fetching, no rendering — just maths.
 */
import Rs from '../../../lib/rupee';
import {
  MAX_LEVEL,
  DEFAULT_LEVEL_PERCENTS,
  DEFAULT_DIRECTS_FOR_LEVEL,
  directsForLevel as planDirectsForLevel,
  referralBonusShare,
  REFERRAL_BONUS_SUMMARY,
} from './referralPlan';

const DAY_MS = 24 * 60 * 60 * 1000;
const num = (v) => Number(v || 0);

function subtreeStats(node) {
  // Iterative DFS over a node's descendants (excludes the node itself).
  let size = 0;
  let active = 0;
  let principal = 0;
  let deepest = node.level;
  const stack = [...(node.children || [])];
  while (stack.length) {
    const n = stack.pop();
    size += 1;
    if (n.is_active) active += 1;
    principal += num(n.wallet?.principal_balance);
    if (n.level > deepest) deepest = n.level;
    if (n.children && n.children.length) stack.push(...n.children);
  }
  return { size, active, principal, depthBelow: deepest - node.level };
}

/**
 * @param {{ roots: object[], nodeMap: Record<string, object>, data: object, turnover: object|null, now?: number }} input
 */
/**
 * The badge a downline member should wear, from the viewer's point of view.
 *
 * TWO INDEPENDENT CONDITIONS decide whether the viewer earns from this member,
 * and until 2026-09-02 there was only one:
 *   is_active  — the member's own principal is at least the active minimum
 *   id_active  — an admin has approved their shopping bill (new members only)
 *
 * An ID-inactive member earns their upline NOTHING no matter how healthy their
 * principal is, so that state has to win the badge — otherwise the tree shows a
 * confident green "Active" next to someone the viewer is earning zero from, and
 * nothing on screen explains the gap.
 */
/**
 * What activation will start paying the viewer, worded from the member's depth
 * (3% / 2% / 1% to the first three uplines on deposits from 2 Oct 2026; money
 * deposited before then paid 5% to the sponsor only — join date irrelevant).
 */
function activationPayoutCopy(user) {
  const share = referralBonusShare(user?.level);
  if (share === null) {
    return `The moment their ID activates the referral bonus on their deposits is paid (${REFERRAL_BONUS_SUMMARY}).`;
  }
  if (share > 0) {
    const older = Number(user?.level) === 1 ? ' (5% on anything they invested before 2 Oct 2026)' : '';
    return `The moment their ID activates you receive ${Math.round(share * 100)}% of everything they have invested from 2 Oct 2026${older}.`;
  }
  return 'The moment their ID activates you start earning your level income on their ROI.';
}

export function memberBadge(user) {
  if (user?.id_gated && user?.id_active === false) {
    return {
      label: 'ID Inactive',
      aria: 'ID inactive',
      chip: 'bg-rose-500/15 text-rose-700',
      text: 'text-rose-700',
      earning: false,
      hint: `This member has not activated their ID yet, so you earn nothing from them until they do. ${activationPayoutCopy(user)}`,
    };
  }
  if (user?.is_active) {
    return { label: 'Active', aria: 'active', chip: 'bg-emerald-500/15 text-emerald-300', text: 'text-emerald-300', earning: true, hint: null };
  }
  return {
    label: 'Locked',
    aria: 'locked',
    chip: 'bg-slate-500/15 text-slate-600',
    text: 'text-slate-600',
    earning: false,
    hint: "This member's own principal is below the active minimum.",
  };
}

export function computeNetworkInsights({ roots = [], nodeMap = {}, data = {}, turnover = null, now = Date.now() }) {
  const nodes = Object.values(nodeMap);
  const total = nodes.length;

  const config = data?.config || {};
  // The API is authoritative; the plan defaults only cover an older payload.
  const maxLevel = config.max_level || MAX_LEVEL;
  const levelPercents = config.level_percents || DEFAULT_LEVEL_PERCENTS;
  const directsForLevel = config.directs_for_level || DEFAULT_DIRECTS_FOR_LEVEL;
  const dailyRoiRate = num(config.daily_roi_percent ?? 0.5) / 100; // fraction/day
  const activeThreshold = num(config.active_threshold ?? 1000);
  const directCount = num(data?.direct_referral_count);
  const unlocked = num(data?.unlocked_levels);

  // Activation + per-level aggregation
  let activeCount = 0;
  const byLevel = {};
  nodes.forEach((n) => {
    const p = num(n.wallet?.principal_balance);
    const L = n.level;
    if (!byLevel[L]) byLevel[L] = { level: L, members: 0, active: 0, principal: 0, activePrincipal: 0 };
    byLevel[L].members += 1;
    byLevel[L].principal += p;
    if (n.is_active) {
      activeCount += 1;
      byLevel[L].active += 1;
      byLevel[L].activePrincipal += p;
    }
  });
  const activationRate = total ? activeCount / total : 0;
  const deepestLevel = nodes.reduce((m, n) => Math.max(m, n.level), 0);

  // Unlock / money-on-the-table
  const unlockedAt = (d) => {
    let c = 0;
    for (let L = 1; L <= maxLevel; L += 1) {
      if ((directsForLevel[L - 1] ?? 99) <= d) c = L;
    }
    return c;
  };
  const lockedLevels = [];
  let lockedActivePrincipal = 0;
  let dailyForgone = 0;
  for (let L = unlocked + 1; L <= maxLevel; L += 1) {
    const lv = byLevel[L];
    if (!lv || lv.members === 0) continue;
    const pct = levelPercents[L - 1] || 0;
    const dailyComm = lv.activePrincipal * dailyRoiRate * pct;
    lockedLevels.push({
      level: L,
      members: lv.members,
      activeMembers: lv.active,
      activePrincipal: lv.activePrincipal,
      percent: pct,
      monthlyForgone: dailyComm * 30,
    });
    lockedActivePrincipal += lv.activePrincipal;
    dailyForgone += dailyComm;
  }
  const monthlyForgone = dailyForgone * 30;

  // The single next step: smallest direct-referral increase that unlocks at
  // least one more level that actually has members.
  let nextStep = null;
  for (const ll of lockedLevels) {
    const targetDirects = directsForLevel[ll.level - 1] ?? planDirectsForLevel(ll.level);
    const need = targetDirects - directCount;
    if (need > 0) {
      const newUnlocked = unlockedAt(targetDirects);
      const gained = lockedLevels.filter((x) => x.level > unlocked && x.level <= newUnlocked);
      nextStep = {
        directsNeeded: need,
        targetDirects,
        levelsGained: gained.map((x) => x.level),
        monthlyGain: gained.reduce((s, x) => s + x.monthlyForgone, 0),
      };
      break;
    }
  }

  // Legs (each direct referral roots a leg)
  const legs = roots
    .map((r) => {
      const s = subtreeStats(r);
      return {
        id: r.id,
        name: r.full_name,
        referralCode: r.referral_code,
        isActive: !!r.is_active,
        teamSize: s.size + 1,
        activeMembers: (r.is_active ? 1 : 0) + s.active,
        principal: num(r.wallet?.principal_balance) + s.principal,
        depth: s.depthBelow + 1,
      };
    })
    .sort((a, b) => b.principal - a.principal || b.teamSize - a.teamSize);
  const totalLegPrincipal = legs.reduce((s, l) => s + l.principal, 0);
  const maxLegShare = totalLegPrincipal > 0 ? legs[0].principal / totalLegPrincipal : 0;

  // Inactive members (closest to reactivation first)
  const inactive = nodes
    .filter((n) => !n.is_active)
    .map((n) => {
      const principal = num(n.wallet?.principal_balance);
      return {
        id: n.id,
        name: n.full_name,
        level: n.level,
        referralCode: n.referral_code,
        principal,
        toReactivate: Math.max(0, activeThreshold - principal),
      };
    })
    .sort((a, b) => a.toReactivate - b.toReactivate);

  // Growth timeline (cumulative + per-month)
  const byMonth = {};
  nodes.forEach((n) => {
    if (!n.created_at) return;
    const d = new Date(n.created_at);
    if (Number.isNaN(d.getTime())) return;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    byMonth[key] = (byMonth[key] || 0) + 1;
  });
  let cum = 0;
  const timeline = Object.keys(byMonth)
    .sort()
    .map((m) => {
      cum += byMonth[m];
      return { month: m, joined: byMonth[m], total: cum };
    });
  const joinedLast30 = nodes.filter((n) => n.created_at && now - new Date(n.created_at).getTime() <= 30 * DAY_MS).length;
  const joinedPrev30 = nodes.filter((n) => {
    if (!n.created_at) return false;
    const age = now - new Date(n.created_at).getTime();
    return age > 30 * DAY_MS && age <= 60 * DAY_MS;
  }).length;

  // Health score (0–100)
  const activationScore = activationRate * 100;
  const depthScore = maxLevel ? (deepestLevel / maxLevel) * 100 : 0;
  let balanceScore;
  if (legs.length <= 1) balanceScore = legs.length === 1 ? 35 : 0;
  else balanceScore = Math.max(0, Math.min(100, ((1 - maxLegShare) / (1 - 1 / legs.length)) * 100));
  const momentumScore = total ? Math.min(100, (joinedLast30 / total) * 250) : 0;
  const healthScore = Math.round(0.4 * activationScore + 0.2 * depthScore + 0.2 * balanceScore + 0.2 * momentumScore);

  const metrics = [
    { key: 'activation', label: 'Activation', value: Math.round(activationScore), hint: `${activeCount}/${total} members active` },
    { key: 'depth', label: 'Depth', value: Math.round(depthScore), hint: `reaches level ${deepestLevel} of ${maxLevel}` },
    { key: 'balance', label: 'Balance', value: Math.round(balanceScore), hint: legs.length > 1 ? `top leg ${Math.round(maxLegShare * 100)}% of volume` : 'single leg' },
    { key: 'momentum', label: 'Momentum', value: Math.round(momentumScore), hint: `${joinedLast30} joined in 30 days` },
  ];

  // Insight cards (ordered, most actionable first)
  const insights = [];
  const pct1 = (x) => `${Math.round(x * 100)}%`;
  if (total === 0) {
    insights.push({ id: 'empty', tone: 'info', icon: 'share', title: 'Your network is empty', detail: 'Share your referral code to start building — every member appears here.' });
  } else {
    if (nextStep && nextStep.monthlyGain > 0) {
      insights.push({
        id: 'unlock',
        tone: 'warning',
        icon: 'lock_open',
        title: `≈ ${Rs}${Math.round(nextStep.monthlyGain).toLocaleString('en-IN')}/mo on the table`,
        detail: `${nextStep.directsNeeded} more direct referral${nextStep.directsNeeded > 1 ? 's' : ''} unlocks level${nextStep.levelsGained.length > 1 ? 's' : ''} ${nextStep.levelsGained.join(', ')} — where you already have members.`,
      });
    }
    if (inactive.length > 0) {
      const closest = inactive[0];
      insights.push({
        id: 'inactive',
        tone: inactive.length / total > 0.4 ? 'critical' : 'warning',
        icon: 'person_off',
        title: `${inactive.length} inactive member${inactive.length > 1 ? 's' : ''}`,
        detail: `They earn you nothing until reactivated. Closest: ${closest.name} — ${Rs}${Math.round(closest.toReactivate).toLocaleString('en-IN')} from active.`,
      });
    }
    if (legs.length > 1 && maxLegShare > 0.6) {
      insights.push({ id: 'concentration', tone: 'warning', icon: 'balance', title: 'Concentration risk', detail: `${pct1(maxLegShare)} of your team volume is in ${legs[0].name}'s leg. Grow your other legs to de-risk.` });
    }
    if (legs.length > 0) {
      insights.push({ id: 'topleg', tone: 'info', icon: 'trophy', title: `Strongest leg: ${legs[0].name}`, detail: `${legs[0].teamSize} member${legs[0].teamSize > 1 ? 's' : ''}, ${pct1(maxLegShare)} of your team volume.` });
    }
    if (total > 0 && joinedLast30 === 0) {
      insights.push({ id: 'stalled', tone: 'warning', icon: 'trending_down', title: 'Momentum stalled', detail: 'No new members joined in the last 30 days.' });
    } else if (joinedLast30 > 0) {
      const trend = joinedPrev30 > 0 ? Math.round(((joinedLast30 - joinedPrev30) / joinedPrev30) * 100) : null;
      insights.push({ id: 'momentum', tone: 'positive', icon: 'trending_up', title: `+${joinedLast30} member${joinedLast30 > 1 ? 's' : ''} in 30 days`, detail: trend != null ? `${trend >= 0 ? '+' : ''}${trend}% vs the prior month.` : 'Keep the momentum going.' });
    }
    if (unlocked >= maxLevel) {
      insights.push({ id: 'allunlocked', tone: 'positive', icon: 'verified', title: 'All levels unlocked', detail: 'You earn commission across your entire network depth.' });
    } else if (activationRate < 0.5 && total >= 3) {
      insights.push({ id: 'lowactivation', tone: 'warning', icon: 'battery_alert', title: `Only ${pct1(activationRate)} of your team is active`, detail: 'Inactive members generate no commission — a reactivation push pays off fast.' });
    }
  }
  const toneRank = { critical: 0, warning: 1, positive: 2, info: 3 };
  insights.sort((a, b) => (toneRank[a.tone] ?? 9) - (toneRank[b.tone] ?? 9));

  return {
    total,
    activeCount,
    inactiveCount: inactive.length,
    activationRate,
    deepestLevel,
    maxLevel,
    unlocked,
    directCount,
    healthScore,
    metrics,
    insights,
    legs,
    maxLegShare,
    inactive,
    timeline,
    joinedLast30,
    joinedPrev30,
    unlock: {
      lockedLevels,
      lockedActivePrincipal,
      dailyForgone,
      monthlyForgone,
      nextStep,
      dailyRoiPercent: num(config.daily_roi_percent ?? 0.5),
    },
  };
}

export default computeNetworkInsights;
