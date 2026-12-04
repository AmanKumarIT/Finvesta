/**
 * The Finevestaa emblem (globe, "F", rising bars and gold swoosh) inside a navy
 * ellipse. Cropped from /Finevestaa-logo.png, so no separate emblem file is
 * needed. Used by LogoMark (sidebars, headers) and the loader.
 */
import { cn } from '@/lib/utils';

// Size of /Finevestaa-logo.png, and the emblem's box inside it (wordmark excluded).
const SRC = { w: 612, h: 408 };
const EMBLEM = { x: 96, y: 11, w: 401, h: 229 };

export function LogoEllipse({ width, height, className, style }) {
  // The emblem fills ~78% of the ellipse's width, centred.
  const scale = (0.78 * width) / EMBLEM.w;
  const boxW = EMBLEM.w * scale;
  const boxH = EMBLEM.h * scale;
  return (
    <span
      aria-hidden="true"
      className={cn('relative block shrink-0 overflow-hidden rounded-[50%] select-none', className)}
      style={{
        width,
        height,
        backgroundColor: '#061a45',
        backgroundImage: 'radial-gradient(ellipse at 50% 35%, #123a82 0%, #0a2457 55%, #061a45 100%)',
        boxShadow: '0 0 0 1px rgb(255 255 255 / 0.14) inset, 0 6px 16px -8px rgb(11 27 58 / 0.55)',
        ...style,
      }}
    >
      <span
        className="absolute block"
        style={{
          left: (width - boxW) / 2,
          top: (height - boxH) / 2,
          width: boxW,
          height: boxH,
          backgroundImage: 'url(/Finevestaa-logo.png)',
          backgroundRepeat: 'no-repeat',
          backgroundSize: `${(SRC.w * scale).toFixed(2)}px ${(SRC.h * scale).toFixed(2)}px`,
          backgroundPosition: `${(-EMBLEM.x * scale).toFixed(2)}px ${(-EMBLEM.y * scale).toFixed(2)}px`,
        }}
      />
    </span>
  );
}

export default LogoEllipse;