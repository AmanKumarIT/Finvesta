/**
 * DemoPanel — the presenter's control surface for the demo deployment.
 *
 * This page is NOT the demo. The demo is the real app: you log in as the demo
 * member and walk the client through the real Dashboard, Wallet and ROI Cycles
 * screens. This page only does the things a live environment cannot do on a
 * meeting's timescale — mint a top-up, age one so a mid-cycle or an exhausted
 * cycle can be shown immediately, and push the payout that would otherwise
 * arrive on the next tick.
 *
 * It is deliberately unglamorous and lives outside the member Layout so it
 * cannot be mistaken for part of the product during a screen share.
 */

import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import { Clock, ExternalLink, KeyRound, Loader2, Play, Plus, RotateCcw, Snowflake } from 'lucide-react';
import api from '../lib/api';
import Rs from '../lib/rupee';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/system';

const money = (v) =>
  parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const KEY_STORE = 'tfg_demo_key';

function Field({ label, htmlFor, children }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium text-foreground">{label}</label>
      {children}
    </div>
  );
}

const STAT_TONES = {
  primary: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  info: 'text-info',
  default: 'text-foreground',
};

function Stat({ label, value, tone = 'default', prefix = true }) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-inset px-3.5 py-3">
      <p className="eyebrow truncate">{label}</p>
      <p className={`num mt-1.5 text-lg leading-tight font-semibold break-words ${STAT_TONES[tone] || STAT_TONES.default}`}>
        {prefix ? Rs : ''}{value}
      </p>
    </div>
  );
}

function Panel({ title, children, className = '' }) {
  return (
    <section className={`surface min-w-0 p-5 sm:p-6 ${className}`}>
      <p className="eyebrow mb-3">{title}</p>
      {children}
    </section>
  );
}

export default function DemoPanel() {
  const [key, setKey] = useState(() => localStorage.getItem(KEY_STORE) || '');
  const [keyInput, setKeyInput] = useState('');
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState('1000');
  const [ageDays, setAgeDays] = useState('0');

  const call = useCallback(async (method, path, body) => {
    const res = await api({
      method,
      url: `/demo${path}`,
      data: body,
      headers: { 'x-demo-key': key },
    });
    return res.data?.data;
  }, [key]);

  const refresh = useCallback(async () => {
    if (!key) return;
    try {
      setState(await call('get', '/state'));
    } catch (err) {
      if (err?.response?.status === 401) {
        localStorage.removeItem(KEY_STORE);
        setKey('');
        toast.error('Demo key rejected');
      }
    }
  }, [key, call]);

  // The clock moves on its own, so the panel has to as well or the presenter
  // is reading a stale balance while the cron credits behind them.
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 10000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (fn, msg) => {
    setBusy(true);
    try {
      const next = await fn();
      setState(next);
      // Prefer what the server says actually happened over an optimistic
      // message: a tick on an already-paid virtual day credits nothing, and
      // claiming success there makes the button look broken.
      if (next?.run?.message) {
        (next.run.paid ? toast.success : toast)(next.run.message);
      } else if (msg) {
        toast.success(msg);
      }
    } catch (err) {
      toast.error(err?.response?.data?.message || err.message || 'Failed');
    } finally {
      setBusy(false);
    }
  };

  if (!key) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-12">
        <form
          onSubmit={(e) => { e.preventDefault(); localStorage.setItem(KEY_STORE, keyInput.trim()); setKey(keyInput.trim()); }}
          className="surface-elevated w-full max-w-sm space-y-6 rounded-2xl p-5 sm:p-6"
        >
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning-soft text-warning">
              <KeyRound className="size-[1.125rem]" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold tracking-tight text-foreground">Demo control</h1>
              <p className="mt-0.5 text-sm text-muted-foreground">Presenter access only.</p>
            </div>
          </div>
          <Field label="Demo key" htmlFor="demo-key">
            <Input
              id="demo-key"
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              className="font-mono"
              placeholder="DEMO_KEY"
            />
          </Field>
          <Button type="submit" size="lg" className="w-full">
            Unlock
          </Button>
        </form>
      </div>
    );
  }

  const clock = state?.clock;
  const cap = state?.cap;
  const cred = state?.credentials;

  return (
    <div className="safe-pt safe-pb min-h-dvh bg-background text-foreground">
      <div className="mx-auto w-full max-w-5xl px-4 pt-6 pb-16 sm:px-6 lg:px-8">

        <header className="mb-6 flex items-start justify-between gap-3 border-b border-border pb-5">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Demo control</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              The client sees the real app. This only speeds up time.
            </p>
          </div>
          <Badge variant="warning" className="shrink-0 uppercase tracking-widest">
            Demo
          </Badge>
        </header>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start">
          {/* Left column — state */}
          <div className="min-w-0 space-y-5">
            {/* ── Clock ── */}
            <Panel title="Virtual clock">
              {clock ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-3">
                    <Clock className="size-5 shrink-0 text-primary" aria-hidden="true" />
                    <p className="num text-2xl font-semibold tracking-tight sm:text-[1.75rem]">
                      {String(clock.virtual_now).slice(0, 10)}
                    </p>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    1 payout every <span className="num font-semibold text-info">{clock.tick_minutes} min</span> = 1 day.
                    A full 300-day cycle runs in <span className="num">{Math.round((clock.tick_minutes * 300) / 60)}</span> hours.
                  </p>
                  <p className="font-mono text-xs break-all text-subtle-foreground">{clock.virtual_now}</p>
                </div>
              ) : (
                <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  Loading…
                </p>
              )}
            </Panel>

            {/* ── Login the client will watch ── */}
            {cred && (
              <Panel title="Demo login">
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="min-w-0 rounded-xl border border-border bg-inset px-3.5 py-2.5">
                    <p className="eyebrow">Email</p>
                    <p className="mt-1 font-mono text-sm break-all text-foreground">{cred.email}</p>
                  </div>
                  <div className="min-w-0 rounded-xl border border-border bg-inset px-3.5 py-2.5">
                    <p className="eyebrow">Password</p>
                    <p className="mt-1 font-mono text-sm break-all text-foreground">{cred.password}</p>
                  </div>
                </div>
                <Button asChild variant="secondary" className="mt-3 h-11 w-full">
                  <a href="/login" target="_blank" rel="noreferrer">
                    Open the member app
                    <ExternalLink aria-hidden="true" />
                  </a>
                </Button>
              </Panel>
            )}

            {/* ── What the member currently sees ── */}
            {cap?.enabled && (
              <Panel title="Member is seeing">
                <div className="grid grid-cols-2 gap-2">
                  <Stat label="Total payout" value={money(cap.max_3x_amount)} tone="primary" />
                  <Stat label="Released" value={money(cap.total_roi_received)} tone="success" />
                  <Stat label="Still to come" value={money(cap.remaining_amount)} tone="warning" />
                  <Stat label="Per day" value={money(cap.daily_roi_total)} tone="info" />
                </div>
                {cap.renewal?.frozen && (
                  <Notice tone="danger" icon={Snowflake} className="mt-3">
                    Withdrawals frozen — {cap.renewal.slots.length} cycle(s) finished.
                    Needs <span className="num font-semibold text-foreground">{Rs}{money(cap.renewal.required_amount)}</span> to reactivate.
                  </Notice>
                )}
                <p className="mt-3 text-xs text-muted-foreground">
                  <span className="num">{cap.investments?.length || 0}</span> top-up cycle(s) running.
                </p>
              </Panel>
            )}
          </div>

          {/* Right column — controls */}
          <div className="min-w-0 space-y-5">
            {/* ── Controls ── */}
            <Panel title="Add demo money">
              <div className="grid grid-cols-2 gap-4">
                <Field label="Amount" htmlFor="demo-amount">
                  <Input
                    id="demo-amount"
                    type="number" inputMode="numeric" value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="num"
                  />
                </Field>
                <Field label="Days already paid" htmlFor="demo-age">
                  <Input
                    id="demo-age"
                    type="number" inputMode="numeric" value={ageDays}
                    onChange={(e) => setAgeDays(e.target.value)}
                    className="num"
                  />
                </Field>
              </div>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                Back-dates the top-up and replays the ROI it would have earned — real ledger rows,
                not a fake number. Today stays open, so the next payout still lands.
                Use <span className="font-semibold text-foreground">0</span> for a fresh top-up,
                <span className="font-semibold text-foreground"> 100</span> for break-even,
                <span className="font-semibold text-foreground"> 300</span> for a finished, frozen cycle.
              </p>
              <Button
                size="lg"
                disabled={busy}
                onClick={() => run(() => call('post', '/topup', { amount: Number(amount), age_days: Number(ageDays) }), 'Top-up added')}
                className="mt-4 w-full"
              >
                {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
                <span className="min-w-0 truncate">Add <span className="num">{Rs}{money(amount)}</span> top-up</span>
              </Button>

              <div className="mt-3 grid grid-cols-2 gap-2">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => run(() => call('post', '/tick'), 'Payout run')}
                  className="h-11"
                >
                  <Play aria-hidden="true" />
                  Run payout now
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => {
                    if (!window.confirm('Wipe the demo account and start clean?')) return;
                    run(() => call('post', '/reset'), 'Demo reset');
                  }}
                  className="h-11"
                >
                  <RotateCcw aria-hidden="true" />
                  Reset demo
                </Button>
              </div>
            </Panel>

            {/* ── Suggested walkthrough ── */}
            <Panel title="Suggested walkthrough">
              <ol className="space-y-4">
                {[
                  'Reset, then add a 1,000 top-up at age 0. Show the dashboard: 3,000 total.',
                  'Open ROI Cycles. Show 1,000 capital + 2,000 profit, 10/day, 300 days, break-even day 100.',
                  'Wait one tick (or Run payout now). Remaining drops 3,000 -> 2,990.',
                  'Add a second 1,000 top-up. Main balance combines; per-cycle panel keeps them separate.',
                  'Add a top-up at age 300 to show a finished cycle and the withdrawal freeze.',
                ].map((line, i) => (
                  <li key={i} className="flex gap-3">
                    <span className="num grid size-6 shrink-0 place-items-center rounded-full bg-primary-soft text-xs font-semibold text-primary">{i + 1}</span>
                    <p className="min-w-0 text-sm leading-relaxed text-muted-foreground">{line}</p>
                  </li>
                ))}
              </ol>
            </Panel>
          </div>
        </div>
      </div>
    </div>
  );
}
