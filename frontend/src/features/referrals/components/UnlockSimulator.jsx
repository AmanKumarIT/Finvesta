/**
 * @file "Money on the table" unlock simulator.
 * Shows the commission the user is forgoing because members sit in levels their
 * direct-referral count hasn't unlocked yet, and the exact next step to capture it.
 * Figures use the real commission %s and ROI rate from the API config.
 */
import { BadgeCheck, LockOpen, Zap } from 'lucide-react';
import Rs from '../../../lib/rupee';
import { formatMoney } from '../model/formatters';
import { EmptyState, IconTile, Meter, Notice } from '@/components/system';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';

export default function UnlockSimulator({ unlock, directCount, unlocked, maxLevel }) {
  const { lockedLevels = [], lockedActivePrincipal = 0, monthlyForgone = 0, nextStep, dailyRoiPercent = 1 } = unlock || {};
  const allUnlocked = unlocked >= maxLevel;

  return (
    <section className="surface min-w-0 overflow-hidden">
      <div className="flex items-start gap-3 border-b border-border p-5 sm:p-6">
        <IconTile icon={LockOpen} tone="warning" />
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold tracking-tight text-foreground">Earnings to unlock</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">
            <span className="num">{directCount}</span> direct referral{directCount === 1 ? '' : 's'} → Levels 1–<span className="num">{unlocked}</span> of <span className="num">{maxLevel}</span> unlocked
          </p>
          <Meter className="mt-3" value={unlocked} max={maxLevel} tone={allUnlocked ? 'success' : 'warning'} label="Levels unlocked" />
        </div>
      </div>

      {allUnlocked ? (
        <EmptyState
          compact
          icon={BadgeCheck}
          title={`All ${maxLevel} levels unlocked`}
          description="You earn commission across your entire network depth."
        />
      ) : lockedLevels.length === 0 ? (
        <EmptyState
          compact
          icon={LockOpen}
          title="Nothing locked away — yet"
          description={`You have no members in your locked levels (${unlocked + 1}–${maxLevel}). As your team deepens, potential earnings will show here.`}
        />
      ) : (
        <>
          <div className="border-b border-border bg-warning-soft px-4 py-5 text-center sm:px-5">
            <p className="eyebrow text-warning">Estimated commission you're missing</p>
            <p className="mt-2 font-display text-3xl font-medium tracking-tight break-words text-warning sm:text-4xl">
              <span className="num">≈ {Rs}{formatMoney(monthlyForgone, { decimals: 0 })}</span>
              <span className="font-sans text-base font-semibold text-warning/70"> /mo</span>
            </p>
            <p className="mt-1.5 text-sm text-muted-foreground">
              across <span className="num">{lockedLevels.length}</span> locked level{lockedLevels.length > 1 ? 's' : ''} holding <span className="num font-medium text-foreground">{Rs}{formatMoney(lockedActivePrincipal, { decimals: 0 })}</span> active principal
            </p>
          </div>

          {nextStep && nextStep.levelsGained.length > 0 && (
            <div className="px-4 pt-4 sm:px-5">
              <Notice
                tone="success"
                icon={Zap}
                title={`Get ${nextStep.directsNeeded} more direct referral${nextStep.directsNeeded > 1 ? 's' : ''}`}
              >
                Unlocks level{nextStep.levelsGained.length > 1 ? 's' : ''} {nextStep.levelsGained.join(', ')} → start earning ≈ <span className="num font-semibold text-foreground">{Rs}{formatMoney(nextStep.monthlyGain, { decimals: 0 })}</span>/mo from members you already have.
              </Notice>
            </div>
          )}

          {/* Per-level breakdown */}
          <div className="px-2 pt-3 sm:px-3">
            <Table>
              <TableHeader className="bg-transparent">
                <TableRow>
                  <TableHead>Level</TableHead>
                  <TableHead className="text-right">Active principal</TableHead>
                  <TableHead className="text-right">Your %</TableHead>
                  <TableHead className="text-right">≈ /mo</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lockedLevels.map((l) => (
                  <TableRow key={l.level}>
                    <TableCell className="py-2.5">
                      <span className="inline-flex items-center rounded-full border border-border bg-neutral-soft px-2 py-0.5 text-2xs font-semibold text-muted-foreground">L{l.level}</span>
                    </TableCell>
                    <TableCell className="num py-2.5 text-right text-foreground">{Rs}{formatMoney(l.activePrincipal, { decimals: 0 })}</TableCell>
                    <TableCell className="num py-2.5 text-right text-muted-foreground">{(l.percent * 100).toFixed(0)}%</TableCell>
                    <TableCell className="num py-2.5 text-right font-semibold text-warning">{Rs}{formatMoney(l.monthlyForgone, { decimals: 0 })}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <p className="px-4 pt-2 pb-4 text-xs leading-snug text-subtle-foreground sm:px-5">
            Estimate = active principal × {dailyRoiPercent}%/day ROI × level commission, over 30 days. Actual earnings vary with each member's ROI program and activity.
          </p>
        </>
      )}
    </section>
  );
}
