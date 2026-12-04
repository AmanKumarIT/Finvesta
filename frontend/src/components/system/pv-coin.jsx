/**
 * The Finevestaa loader — the brand's moving mark.
 *
 * The Finevestaa emblem in a navy ellipse, a gold arc circling it (like the
 * swoosh in the logo) and a soft light sweeping across (styles under
 * ".fv-loader" in index.css). It appears on the auth screens (`CoinStage`) and
 * stands in as the loading animation (`CoinLoader`). Everything here is
 * decorative, so it is hidden from assistive tech; loaders carry their own
 * status text.
 *
 * Export names (PvCoin, CoinLoader, CoinStage) are kept so existing imports
 * keep working. index.html holds a hand-written copy of the loader for the
 * pre-React splash — keep the two in step when the artwork changes.
 */
import { useRef } from 'react';
import { cn } from '@/lib/utils';
import { LogoEllipse } from './logo-ellipse';

/* ── Mark ──────────────────────────────────────────────────────────────── */

/**
 * @param size   diameter in px of the circle the arc travels on
 * @param speed  seconds per revolution of the arc
 * @param intro  play the scale-in entrance once on mount
 * @param glow   soft blue light behind the mark
 */
export function PvCoin({ size = 160, speed = 9, intro = false, glow = false, className, style }) {
  // Start every loader at the same point of one shared clock, so a loader that
  // replaces another (splash → route → page) keeps turning instead of
  // restarting.
  const delay = useRef(null);
  if (delay.current === null) {
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    delay.current = `${-(now % (speed * 1000)).toFixed(0)}ms`;
  }
  const width = Math.round(size * 0.78);
  const height = Math.round(width / 1.5);

  return (
    <div
      aria-hidden="true"
      className={cn('fv-loader', intro && 'fv-loader--intro', className)}
      style={{ '--fv-size': `${size}px`, '--fv-speed': `${speed}s`, '--fv-delay': delay.current, ...style }}
    >
      {glow ? <span className="fv-loader__glow" /> : null}
      <span className="fv-loader__track" />
      <span className="fv-loader__ring" />
      <span className="fv-loader__badge" style={{ width, height }}>
        <LogoEllipse width={width} height={height} />
        <span className="fv-loader__sheen" />
      </span>
    </div>
  );
}

/* ── Loader ────────────────────────────────────────────────────────────── */

/** The mark as a loading indicator. `label` is announced, and shown when `caption`. */
export function CoinLoader({ size = 72, label = 'Loading', caption = false, className }) {
  return (
    <span role="status" className={cn('inline-flex flex-col items-center gap-5', className)}>
      <PvCoin size={size} speed={1.8} glow />
      {caption ? <span className="eyebrow !text-subtle-foreground">{label}</span> : <span className="sr-only">{label}</span>}
    </span>
  );
}

/* ── Landing stage ─────────────────────────────────────────────────────── */

// Fixed positions so the dust looks scattered but never reshuffles on render.
const DUST = [
  [14, 62, 3, 7.5, 0, 10], [24, 30, 2, 9, 1.2, -8], [33, 78, 2, 8, 3.1, 6], [44, 18, 3, 10, 0.6, -12],
  [58, 84, 2, 7, 2.2, 9], [68, 24, 2, 8.5, 4.0, 12], [78, 66, 3, 9.5, 1.7, -7], [86, 40, 2, 7.5, 3.4, 8],
  [8, 42, 2, 9, 4.6, 5], [52, 8, 2, 8, 5.2, -5], [92, 72, 2, 10, 2.8, -10], [38, 92, 3, 8.5, 5.8, 7],
];

/**
 * The mark on its stage: halo, slow light rays, two orbits and drifting dust.
 */
export function CoinStage({ size = 220, className }) {
  const orbits = (half) => (
    <div className={cn('fv-stage__orbit', `fv-stage__orbit--${half}`)}>
      <div className="fv-stage__ring" style={{ '--ring-inset': '7%', '--ring-lean': '-12deg', '--ring-speed': '13s' }}><i /></div>
      <div className="fv-stage__ring" style={{ '--ring-inset': '-3%', '--ring-lean': '14deg', '--ring-speed': '21s', '--ring-direction': 'reverse', borderColor: 'rgb(11 138 90 / 0.25)' }}><i /></div>
    </div>
  );

  return (
    <div
      aria-hidden="true"
      className={cn('fv-stage', className)}
      style={{ '--stage-size': `${Math.round(size * 1.72)}px` }}
    >
      <span className="fv-stage__rays" />
      <span className="fv-stage__halo" />
      <span className="fv-stage__floor" />
      {orbits('far')}
      <PvCoin size={size} speed={9} intro />
      {orbits('near')}
      {DUST.map(([left, top, s, d, delay, x], i) => (
        <span
          key={i}
          className="fv-stage__dust"
          style={{ left: `${left}%`, top: `${top}%`, '--s': `${s}px`, '--d': `${d}s`, '--delay': `${delay}s`, '--x': `${x}px` }}
        />
      ))}
    </div>
  );
}

export default PvCoin;