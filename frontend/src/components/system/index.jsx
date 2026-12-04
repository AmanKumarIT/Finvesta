/**
 * The Future Growth — shared application components.
 *
 * Pages compose these instead of hand-rolling surfaces, so every screen
 * speaks the same visual language. Primitives (Button, Dialog, Tabs, …) live
 * in `@/components/ui`; this file holds the product-level building blocks.
 */
import { Link } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, Check, CheckCircle2, CircleDashed, Clock3, Copy, Inbox, Loader2,
  RefreshCw, XCircle, Ban, PauseCircle, Hourglass,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { copyText, COPY_FAILED } from '@/lib/clipboard';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
// import { CoinLoader } from './pv-coin';
import { CoinLoader } from './pv-coin';
import { LogoEllipse } from './logo-ellipse';

/* ── Brand ─────────────────────────────────────────────────────────────── */

// The emblem (globe, "F", rising bars, swoosh) from the brand logo, shown in a
// navy ellipse so it reads on the light theme. `size` is the height; the
// ellipse is 1.5x as wide. The artwork is cropped from /Finevestaa-logo.png.
export function LogoMark({ className, size = 40 }) {
  return <LogoEllipse width={Math.round(size * 1.5)} height={size} className={className} />;
}

export function Wordmark({ className, subtitle }) {
  return (
    <span className={cn('flex min-w-0 flex-col leading-none', className)}>
      <span className="truncate font-display text-base font-medium tracking-[-0.01em] text-foreground">
        Finevestaa
      </span>
      {subtitle ? <span className="mt-1.5 truncate text-[0.625rem] font-semibold tracking-[0.18em] text-primary/80 uppercase">{subtitle}</span> : null}
    </span>
  );
}

/**
 * Applies (true) or clears (false) the core-member "Noir" theme on <html>, so
 * portalled overlays inherit it. `undefined` leaves the current theme alone —
 * full-screen member routes use that to keep whatever the shell set.
 */
export function useCoreTheme(isCore) {
  useEffect(() => {
    if (isCore === undefined || isCore === null) return;
    const root = document.documentElement;
    if (isCore) root.setAttribute('data-theme', 'core');
    else root.removeAttribute('data-theme');
  }, [isCore]);
}

/* ── Page scaffolding ──────────────────────────────────────────────────── */

/** Standard page container. `width`: 'member' (reading width) | 'wide' (admin/data). */
export function Page({ children, className, width = 'member' }) {
  return (
    <div
      className={cn(
        'mx-auto w-full px-5 pt-6 pb-10 sm:px-8 sm:pt-9 lg:px-10 lg:pt-10',
        width === 'member' && 'max-w-6xl',
        width === 'wide' && 'max-w-[90rem]',
        width === 'narrow' && 'max-w-3xl',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function PageHeader({ title, description, eyebrow, actions, back, className }) {
  return (
    <header className={cn('mb-7 flex flex-col gap-5 sm:mb-9 sm:flex-row sm:items-end sm:justify-between', className)}>
      <div className="min-w-0">
        {back ? (
          <Link
            to={back.to}
            className="mb-4 inline-flex items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {back.label || 'Back'}
          </Link>
        ) : null}
        {eyebrow ? (
          <p className="eyebrow mb-2.5 flex items-center gap-2.5 !text-primary">
            <span className="h-px w-5 bg-primary/60" aria-hidden="true" />
            {eyebrow}
          </p>
        ) : null}
        <h1 className="font-display text-[1.5rem] leading-[1.15] font-medium tracking-[-0.02em] text-foreground sm:text-[1.75rem]">
          {title}
        </h1>
        {description ? <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2 sm:justify-end">{actions}</div> : null}
    </header>
  );
}

/** A titled group of content. Renders as a card unless `plain`. */
export function Section({ title, description, actions, children, className, contentClassName, plain = false, id }) {
  const body = (
    <>
      {(title || actions) && (
        <div className={cn('flex flex-wrap justify-between gap-x-4 gap-y-2', description ? 'items-start' : 'items-center', plain ? 'mb-4' : 'px-5 pt-5 sm:px-6 sm:pt-6')}>
          <div className="min-w-0">
            {title ? <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2> : null}
            {description ? <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      )}
      <div className={cn(!plain && 'p-5 sm:p-6', !plain && (title || actions) && 'pt-4 sm:pt-5', contentClassName)}>{children}</div>
    </>
  );
  if (plain) return <section id={id} className={className}>{body}</section>;
  return <section id={id} className={cn('surface min-w-0', className)}>{body}</section>;
}

/* ── Numbers ───────────────────────────────────────────────────────────── */

const TONE_TEXT = {
  default: 'text-foreground',
  muted: 'text-muted-foreground',
  positive: 'text-success',
  negative: 'text-danger',
  warning: 'text-warning',
  info: 'text-info',
  primary: 'text-primary',
};

/**
 * Wraps an already-formatted amount (formatting stays with each page so its
 * precision and locale are untouched). Adds tabular figures and tone.
 */
export function Amount({ children, tone = 'default', className, as: Comp = 'span' }) {
  return <Comp className={cn('num font-semibold whitespace-nowrap', TONE_TEXT[tone], className)}>{children}</Comp>;
}

export function StatCard({ label, value, hint, icon: Icon, tone = 'default', className, valueClassName, footer, emphasis = false, onClick }) {
  const Comp = onClick ? 'button' : 'div';
  return (
    <Comp
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'surface @container flex min-w-0 flex-col gap-4 p-5 text-left sm:p-6',
        onClick && 'transition-colors hover:border-border-gold hover:bg-elevated',
        emphasis && 'surface-hero',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="eyebrow line-clamp-2 leading-snug">{label}</span>
        {Icon ? (
          <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-elevated', TONE_TEXT[tone] || 'text-muted-foreground')}>
            <Icon className="size-3.5" aria-hidden="true" />
          </span>
        ) : null}
      </div>
      {/* Amounts never break mid-number: they stay on one line and the type
          scales with the card's own width (container query units). */}
      <div
        className={cn(
          'num min-w-0 text-[clamp(0.875rem,10cqi,1.375rem)] leading-tight font-semibold tracking-[-0.02em] whitespace-nowrap',
          tone !== 'default' && TONE_TEXT[tone],
          valueClassName,
        )}
      >
        {value}
      </div>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {footer}
    </Comp>
  );
}

/** Label/value rows for detail views. items: [{ label, value, mono?, emphasis? }] */
export function DataList({ items, className, columns = 1 }) {
  return (
    <dl className={cn('grid gap-x-6', columns === 2 && 'sm:grid-cols-2', className)}>
      {items.filter(Boolean).map((item, i) => (
        <div key={item.key || i} className="flex min-w-0 items-baseline justify-between gap-4 border-b border-border py-3 last:border-b-0">
          <dt className="shrink-0 text-sm text-muted-foreground">{item.label}</dt>
          <dd className={cn('min-w-0 text-right text-sm font-medium break-words text-foreground', item.mono && 'font-mono text-xs', item.num && 'num', item.className)}>
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/* ── Status ────────────────────────────────────────────────────────────── */

const STATUS_MAP = {
  approved: ['success', CheckCircle2], completed: ['success', CheckCircle2], active: ['success', CheckCircle2],
  success: ['success', CheckCircle2], paid: ['success', CheckCircle2], credited: ['success', CheckCircle2], verified: ['success', CheckCircle2],
  pending: ['warning', Clock3], processing: ['info', Loader2], review: ['warning', Clock3], submitted: ['info', Clock3],
  rejected: ['danger', XCircle], failed: ['danger', XCircle], declined: ['danger', XCircle], blocked: ['danger', Ban],
  cancelled: ['neutral', Ban], canceled: ['neutral', Ban], expired: ['neutral', Hourglass], inactive: ['neutral', PauseCircle],
  paused: ['neutral', PauseCircle], hold: ['warning', PauseCircle], held: ['warning', PauseCircle], matured: ['info', CheckCircle2],
  closed: ['neutral', CircleDashed],
};

/** Status chip with icon + text so it never relies on colour alone. */
export function StatusBadge({ status, label, variant, icon, className }) {
  const key = String(status || '').toLowerCase();
  const [mapped, MappedIcon] = STATUS_MAP[key] || ['neutral', CircleDashed];
  const Icon = icon === null ? null : icon || MappedIcon;
  const text = label || (key ? key.charAt(0).toUpperCase() + key.slice(1) : '—');
  return (
    <Badge variant={variant || mapped} className={cn('gap-1 capitalize', className)}>
      {Icon ? <Icon aria-hidden="true" className={cn(key === 'processing' && 'animate-spin')} /> : null}
      {text}
    </Badge>
  );
}

/* ── States ────────────────────────────────────────────────────────────── */

export function Spinner({ className, label = 'Loading' }) {
  return (
    <span role="status" className="inline-flex items-center">
      <Loader2 className={cn('size-5 animate-spin text-primary', className)} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Page-level loading: the ₱V coin, centred where the page will appear. */
export function PageLoader({ className }) {
  return (
    <div className={cn('flex min-h-[62dvh] w-full items-center justify-center px-5', className)} aria-busy="true" aria-live="polite">
      <CoinLoader caption />
    </div>
  );
}

/** Full-viewport fallback for route-level Suspense. */
export function RouteFallback() {
  return (
    <div className="flex min-h-[62dvh] items-center justify-center">
      <CoinLoader />
    </div>
  );
}

export function EmptyState({ icon: Icon = Inbox, title, description, action, className, compact = false }) {
  return (
    <div className={cn('flex flex-col items-center justify-center text-center', compact ? 'gap-2.5 py-9' : 'gap-3.5 py-16', className)}>
      <span className="flex size-11 items-center justify-center rounded-full border border-border bg-elevated text-muted-foreground shadow-[0_0_0_6px_var(--neutral-soft)]">
        <Icon className="size-5" aria-hidden="true" />
      </span>
      <div className="max-w-sm">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}

export function ErrorState({ title = 'Something went wrong', description, onRetry, className, compact = false }) {
  return (
    <div role="alert" className={cn('flex flex-col items-center justify-center text-center', compact ? 'gap-2.5 py-9' : 'gap-3.5 py-16', className)}>
      <span className="flex size-11 items-center justify-center rounded-full border border-danger/25 bg-danger-soft text-danger">
        <AlertCircle className="size-5" aria-hidden="true" />
      </span>
      <div className="max-w-sm">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw /> Try again
        </Button>
      ) : null}
    </div>
  );
}

/** Inline callout for rules, warnings and blocked-action explanations. */
export function Notice({ tone = 'info', title, children, icon: Icon, action, className }) {
  const tones = {
    info: 'border-info/25 bg-info-soft text-info',
    success: 'border-success/25 bg-success-soft text-success',
    warning: 'border-warning/25 bg-warning-soft text-warning',
    danger: 'border-danger/25 bg-danger-soft text-danger',
    neutral: 'border-border bg-elevated text-muted-foreground',
  };
  const DefaultIcon = { info: AlertCircle, success: CheckCircle2, warning: AlertCircle, danger: XCircle, neutral: AlertCircle }[tone];
  const I = Icon || DefaultIcon;
  return (
    <div className={cn('flex gap-3 rounded-xl border p-4 sm:px-5', tones[tone], className)} role={tone === 'danger' ? 'alert' : undefined}>
      <I className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 text-sm">
        {title ? <p className="font-semibold text-foreground">{title}</p> : null}
        {children ? <div className={cn('leading-relaxed text-muted-foreground', title && 'mt-1')}>{children}</div> : null}
        {action ? <div className="mt-3">{action}</div> : null}
      </div>
    </div>
  );
}

/* ── Controls ──────────────────────────────────────────────────────────── */

/**
 * Segmented control with a sliding indicator.
 * Interaction pattern adapted from Skiper UI's animated tab components
 * (https://skiper-ui.com — free tier, attribution in CREDITS.md), rebuilt on
 * `motion` and the app tokens. Keyboard: arrow keys move between options.
 *
 * options: [{ value, label, icon?, count? }]
 */
export function SegmentedControl({ options, value, onChange, className, size = 'md', ariaLabel, fullWidth = false }) {
  const id = useId();
  const reduce = useReducedMotion();
  const listRef = useRef(null);
  // Fade the trailing edge while options are scrolled out of view, so hidden
  // options are discoverable.
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const check = () => setClipped(el.scrollWidth - el.scrollLeft - el.clientWidth > 2);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    el.addEventListener('scroll', check, { passive: true });
    return () => { ro.disconnect(); el.removeEventListener('scroll', check); };
  }, [options.length]);
  useEffect(() => {
    // Keep the selected option in view.
    // Horizontal only, inside the control — never scrolls the page.
    const list = listRef.current;
    const el = list?.querySelector('[aria-selected="true"]');
    if (!list || !el) return;
    const left = el.offsetLeft - list.scrollLeft;
    if (left < 0) list.scrollLeft += left - 8;
    else if (left + el.offsetWidth > list.clientWidth) list.scrollLeft += left + el.offsetWidth - list.clientWidth + 8;
  }, [value]);
  const onKeyDown = (e) => {
    const idx = options.findIndex((o) => o.value === value);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length;
      onChange(options[next].value);
      const btn = e.currentTarget.querySelectorAll('[role="tab"]')[next];
      btn?.focus();
    }
  };
  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn(
        'scrollbar-none relative inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-inset p-1',
        fullWidth && 'flex w-full',
        clipped && '[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent)]',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const Icon = opt.icon;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.value)}
            className={cn(
              'relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 font-semibold whitespace-nowrap transition-colors',
              // 40-44px tall on touch screens, compact from sm up.
              size === 'sm' ? 'h-9 text-xs sm:h-7' : 'h-10 text-sm sm:h-8',
              fullWidth && 'flex-1',
              active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {active && (
              <motion.span
                layoutId={`seg-${id}`}
                className="absolute inset-0 rounded-lg border border-border-strong bg-overlay shadow-[0_1px_0_rgb(255_255_255/0.06)_inset,0_4px_12px_-6px_rgb(0_0_0/0.6)]"
                transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 500, damping: 38 }}
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {Icon ? <Icon className="size-3.5" aria-hidden="true" /> : null}
              {opt.label}
              {opt.count != null ? (
                <span className={cn('num rounded-full px-1.5 text-2xs', active ? 'bg-primary-soft text-primary' : 'bg-neutral-soft')}>{opt.count}</span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Icon button that copies `value` to the clipboard, for values too long to
 * read or retype reliably (UPI IDs, wallet addresses). Shows a tick once copied.
 */
export function CopyButton({ value, label = 'Copy', className }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (e) => {
    e.stopPropagation();
    if (await copyText(String(value))) {
      toast.success('Copied!');
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error(COPY_FAILED);
    }
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      onClick={copy}
      aria-label={label}
      title={label}
      className={cn('shrink-0', copied && 'text-success hover:text-success', className)}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </Button>
  );
}

/** Label + control + hint/error wiring. Pass the control's id as `htmlFor`. */
export function Field({ label, htmlFor, hint, error, children, className, required, optional }) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      {label ? (
        <label htmlFor={htmlFor} className="text-xs font-medium tracking-[0.01em] text-muted-foreground">
          {label}
          {required ? <span className="ml-0.5 text-danger" aria-hidden="true">*</span> : null}
          {optional ? <span className="ml-1.5 text-xs font-normal text-subtle-foreground">Optional</span> : null}
        </label>
      ) : null}
      {children}
      {error ? (
        <p id={htmlFor ? `${htmlFor}-error` : undefined} className="text-xs font-medium text-danger" role="alert">{error}</p>
      ) : hint ? (
        <p id={htmlFor ? `${htmlFor}-hint` : undefined} className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** Native select styled like Input — keeps existing onChange(e) handlers intact. */
export function NativeSelect({ className, children, ...props }) {
  return (
    <select
      className={cn(
        'h-(--field-h) w-full min-w-0 appearance-none rounded-lg border border-input bg-inset bg-[length:14px] bg-[right_0.75rem_center] bg-no-repeat px-3.5 pr-9 text-sm text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.25)_inset] transition-colors outline-none hover:border-border-strong focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/15 disabled:opacity-50',
        "bg-[url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' fill='none' viewBox='0 0 24 24' stroke='%23a2ada4' stroke-width='2'%3E%3Cpath stroke-linecap='round' stroke-linejoin='round' d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")]",
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
}

/** Thin progress meter with an accessible value. */
export function Meter({ value, max = 100, tone = 'primary', className, label }) {
  const pct = Math.max(0, Math.min(100, max > 0 ? (value / max) * 100 : 0));
  const tones = { primary: 'bg-gold-metal', success: 'bg-success', warning: 'bg-warning', danger: 'bg-danger', info: 'bg-info' };
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      aria-label={label}
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-neutral-soft shadow-[0_1px_1px_rgb(0_0_0/0.4)_inset]', className)}
    >
      <div className={cn('h-full rounded-full transition-[width] duration-700 ease-out-quint', tones[tone])} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Responsive record list item for mobile-friendly tables. */
export function RecordRow({ leading, title, subtitle, trailing, meta, onClick, className, children }) {
  const Comp = onClick ? 'button' : 'div';
  return (
    <Comp
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'flex w-full min-w-0 items-center gap-3.5 px-5 py-3.5 text-left sm:px-6',
        onClick && 'transition-colors hover:bg-accent focus-visible:bg-accent',
        className,
      )}
    >
      {leading}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-foreground">{title}</div>
        {subtitle ? <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div> : null}
        {children}
      </div>
      {(trailing || meta) && (
        <div className="flex shrink-0 flex-col items-end gap-1 text-right">
          {trailing}
          {meta ? <div className="text-xs text-muted-foreground">{meta}</div> : null}
        </div>
      )}
    </Comp>
  );
}

/** Rounded icon tile for list leading slots. */
export function IconTile({ icon: Icon, tone = 'neutral', className }) {
  const tones = {
    neutral: 'bg-elevated text-muted-foreground',
    success: 'bg-success-soft text-success',
    danger: 'bg-danger-soft text-danger',
    warning: 'bg-warning-soft text-warning',
    info: 'bg-info-soft text-info',
    primary: 'bg-primary-soft text-primary',
  };
  return (
    <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-[0.625rem]', tones[tone], className)}>
      <Icon className="size-4" aria-hidden="true" />
    </span>
  );
}

/** Small toolbar wrapper for filters above lists/tables. */
export function Toolbar({ children, className }) {
  return <div className={cn('mb-5 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center', className)}>{children}</div>;
}
