import { MotionConfig } from 'motion/react';
import { TooltipProvider } from '@/components/ui/tooltip';

/**
 * App-wide UI providers. Loaded lazily by App.jsx so motion and Radix stay
 * out of the entry chunk. `reducedMotion="user"` makes every motion component
 * honour the OS "reduce motion" setting.
 */
export default function MotionShell({ children }) {
  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={300}>{children}</TooltipProvider>
    </MotionConfig>
  );
}
