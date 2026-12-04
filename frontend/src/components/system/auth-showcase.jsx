import { LogoMark } from '@/components/system';
import { CoinStage } from '@/components/system/pv-coin';

/**
 * The landing side of the auth screens (desktop): brand lockup, the revolving
 * ₱V coin on its stage, and a plain description of the portal. Login and
 * Register pass their own copy.
 *
 * points: [{ icon, title, text }]
 */
export default function AuthShowcase({ eyebrow, headline, text, points }) {
  return (
    <div className="relative hidden min-h-dvh flex-col justify-between border-r border-border px-10 py-10 lg:flex xl:px-16">
      <div className="flex items-center gap-3">
        <LogoMark size={34} />
        <span className="font-display text-base font-medium tracking-[-0.01em] text-foreground">Finevestaa</span>
      </div>

      <div className="flex flex-col items-center py-6 text-center">
        <CoinStage size={184} />
        <p className="eyebrow mt-2 flex items-center gap-2.5 !text-primary">
          <span className="h-px w-6 bg-primary/60" aria-hidden="true" />
          {eyebrow}
          <span className="h-px w-6 bg-primary/60" aria-hidden="true" />
        </p>
        <p className="mt-4 max-w-md font-display text-[2rem] leading-[1.12] font-medium tracking-[-0.025em] text-foreground xl:text-[2.375rem]">
          {headline}
        </p>
        <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted-foreground">{text}</p>
      </div>

      <div>
        <ul className="grid grid-cols-3 gap-6 border-t border-border pt-7">
          {points.map(({ icon: Icon, title, text: body }) => (
            <li key={title} className="min-w-0">
              <span className="flex size-8 items-center justify-center rounded-lg border border-border-gold bg-primary-soft text-primary">
                <Icon className="size-3.5" aria-hidden="true" />
              </span>
              <p className="mt-3 text-xs font-semibold text-foreground">{title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{body}</p>
            </li>
          ))}
        </ul>
        <p className="mt-8 text-2xs tracking-wide text-subtle-foreground">© Finevestaa</p>
      </div>
    </div>
  );
}
