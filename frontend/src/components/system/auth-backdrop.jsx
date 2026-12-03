/**
 * Auth-screen backdrop. The spotlight sweep is adapted from Aceternity UI's
 * free "Spotlight" component (https://ui.aceternity.com/components/spotlight),
 * recoloured emerald so it plays against the coin's gold; a fine grid gives a ledger-paper texture.
 * Static CSS/SVG — the spotlight animates once on mount, and the global
 * reduced-motion rule collapses that animation.
 */
export default function AuthBackdrop() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      <div
        className="absolute inset-0 opacity-[0.3]"
        style={{
          backgroundImage:
            'linear-gradient(to right, var(--border) 1px, transparent 1px), linear-gradient(to bottom, var(--border) 1px, transparent 1px)',
          backgroundSize: '64px 64px',
          maskImage: 'radial-gradient(ellipse 70% 60% at 50% 30%, #000 30%, transparent 75%)',
          WebkitMaskImage: 'radial-gradient(ellipse 70% 60% at 50% 30%, #000 30%, transparent 75%)',
        }}
      />
      <svg
        className="fv-spotlight absolute -top-40 left-0 h-[169%] w-[138%] lg:-top-20 lg:left-60 lg:w-[84%]"
        viewBox="0 0 3787 2842"
        fill="none"
      >
        <g filter="url(#fv-spot-filter)">
          <ellipse
            cx="1924.71" cy="273.501" rx="1924.71" ry="273.501"
            transform="matrix(-0.822377 -0.568943 -0.568943 0.822377 3631.88 2291.09)"
            fill="var(--brand-blue)" fillOpacity="0.14"
          />
        </g>
        <defs>
          <filter id="fv-spot-filter" x="0.860352" y="0.838989" width="3785.16" height="2840.26" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feFlood floodOpacity="0" result="BackgroundImageFix" />
            <feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
            <feGaussianBlur stdDeviation="151" result="effect1_foregroundBlur" />
          </filter>
        </defs>
      </svg>
      <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-background to-transparent" />
    </div>
  );
}
