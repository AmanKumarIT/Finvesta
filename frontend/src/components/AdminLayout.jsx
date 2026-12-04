import { Outlet, NavLink, Link, useLocation } from 'react-router-dom';
import { useState, Suspense } from 'react';
import {
  LayoutDashboard, Users, ClipboardList, Megaphone, Settings, LineChart, Download,
  ShieldCheck, ArrowLeftRight, LogOut, MoreHorizontal, UserRound,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { useAuth } from '../features/auth/AuthProvider';
import { LogoMark, Wordmark, RouteFallback, useCoreTheme } from '@/components/system';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

// Same destinations as the previous admin shell (bottom bar + header shortcuts),
// plus Transactions, now grouped for the sidebar.
const NAV_GROUPS = [
  {
    label: 'Operations',
    items: [
      { to: '/admin', label: 'Dashboard', short: 'Dash', icon: LayoutDashboard, end: true },
      { to: '/admin/requests', label: 'Requests', short: 'Requests', icon: ClipboardList },
      { to: '/admin/users', label: 'Users', short: 'Users', icon: Users },
      { to: '/admin/transactions', label: 'Transactions', icon: ArrowLeftRight },
    ],
  },
  {
    label: 'Insights',
    items: [
      { to: '/admin/analytics', label: 'Analytics & leaderboard', icon: LineChart },
      { to: '/admin/exports', label: 'Download reports', icon: Download },
    ],
  },
  {
    label: 'Configuration',
    items: [
      { to: '/admin/promotions', label: 'Promotions', short: 'Promos', icon: Megaphone },
      { to: '/admin/payment-settings', label: 'Payment settings', short: 'Config', icon: Settings },
      { to: '/admin/withdrawal-exemptions', label: 'Withdrawal exemptions', icon: ShieldCheck },
    ],
  },
];

// Mobile bottom bar: the five slots admins already know, in the same order.
const BOTTOM = [
  { to: '/admin', label: 'Dash', icon: LayoutDashboard, end: true },
  { to: '/admin/users', label: 'Users', icon: Users },
  { to: '/admin/requests', label: 'Requests', icon: ClipboardList },
  { to: '/admin/promotions', label: 'Promos', icon: Megaphone },
  { to: '/admin/payment-settings', label: 'Config', icon: Settings },
];

// Header shortcuts kept from the previous shell.
const SHORTCUTS = [
  { to: '/admin/withdrawal-exemptions', label: 'Withdrawal Exemptions (₹10,000 top-up)', icon: ShieldCheck },
  { to: '/admin/analytics', label: 'Analytics & Leaderboard', icon: LineChart },
  { to: '/admin/exports', label: 'Download Reports', icon: Download },
];

function SideItem({ item, onNavigate }) {
  const Icon = item.icon;
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          'relative flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors lg:h-9',
          isActive
            ? 'bg-primary-soft text-foreground shadow-[0_0_0_1px_var(--primary-soft)_inset]'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && <span className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-full bg-gold-metal" aria-hidden="true" />}
          <Icon className={cn('size-4 shrink-0', isActive && 'text-primary')} aria-hidden="true" />
          <span className="truncate">{item.label}</span>
        </>
      )}
    </NavLink>
  );
}

function Groups({ onNavigate }) {
  return (
    <nav aria-label="Admin" className="flex flex-col gap-7">
      {NAV_GROUPS.map((g) => (
        <div key={g.label}>
          <p className="mb-2.5 px-3 text-[0.625rem] font-semibold tracking-[0.18em] text-subtle-foreground uppercase">{g.label}</p>
          <div className="flex flex-col gap-0.5">
            {g.items.map((it) => <SideItem key={it.to} item={it} onNavigate={onNavigate} />)}
          </div>
        </div>
      ))}
    </nav>
  );
}

function FooterActions({ onLogout, onNavigate }) {
  return (
    <div className="flex flex-col gap-1 border-t border-border p-3.5">
      <Button asChild variant="ghost" className="justify-start">
        <Link to="/dashboard" onClick={onNavigate}><UserRound /> Switch to member view</Link>
      </Button>
      <Button variant="ghost" className="justify-start" onClick={onLogout}>
        <LogOut /> Sign out
      </Button>
    </div>
  );
}

export default function AdminLayout() {
  const { logout } = useAuth();
  useCoreTheme(false); // the admin console never uses the member Noir theme
  const location = useLocation();
  const reduce = useReducedMotion();
  const [moreOpen, setMoreOpen] = useState(false);
  const close = () => setMoreOpen(false);

  return (
    <TooltipProvider delayDuration={300}>
      <div className="min-h-dvh">
        {/* ── Desktop sidebar ─────────────────────────────────────── */}
        <aside className="fixed inset-y-0 left-0 z-40 hidden w-[var(--sidebar-w)] flex-col border-r border-border bg-surface/55 backdrop-blur-xl lg:flex">
          <Link to="/admin" className="flex items-center gap-3 px-6 pt-7 pb-9">
            <LogoMark size={34} />
            <Wordmark subtitle="Admin console" />
          </Link>
          <div className="flex-1 overflow-y-auto px-3.5">
            <Groups />
          </div>
          <FooterActions onLogout={logout} />
        </aside>

        {/* ── Mobile / tablet header ──────────────────────────────── */}
        <header className="safe-pt sticky top-0 z-40 border-b border-border bg-background/80 backdrop-blur-xl lg:hidden">
          <div className="flex h-[var(--header-h)] items-center justify-between gap-2 px-4">
            <Link to="/admin" className="flex min-w-0 items-center gap-3">
              <LogoMark size={30} />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-display text-base leading-tight font-medium tracking-[-0.01em]">Finevestaa</span>
                <span className="inline-flex items-center gap-1.5 text-[0.625rem] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" /> Admin panel
                </span>
              </span>
            </Link>
            <div className="flex shrink-0 items-center">
              {SHORTCUTS.map(({ to, label, icon: Icon }) => (
                <Tooltip key={to}>
                  <TooltipTrigger asChild>
                    <Button asChild variant="ghost" size="icon" className="size-9 min-[400px]:size-10">
                      <Link to={to} aria-label={label}><Icon /></Link>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              ))}
              <Button variant="ghost" size="icon" aria-label="Sign out" onClick={logout} className="size-9 min-[400px]:size-10">
                <LogOut />
              </Button>
            </div>
          </div>
        </header>

        <main className="pb-nav lg:pb-10 lg:pl-[var(--sidebar-w)]">
          <motion.div
            key={location.pathname}
            initial={reduce ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <Suspense fallback={<RouteFallback />}>
              <Outlet />
            </Suspense>
          </motion.div>
        </main>

        {/* ── Mobile bottom bar ───────────────────────────────────── */}
        <nav aria-label="Admin primary" className="safe-pb fixed inset-x-0 bottom-0 z-40 border-t border-border bg-surface/85 backdrop-blur-xl lg:hidden">
          <div className="mx-auto grid h-[var(--bottom-nav-h)] max-w-2xl grid-cols-7 px-1">
            {BOTTOM.map(({ to, label, icon: Icon, end }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                className={({ isActive }) =>
                  cn('flex flex-col items-center justify-center gap-1 text-[0.625rem] font-medium tracking-[0.02em] transition-colors', isActive ? 'text-foreground' : 'text-subtle-foreground')
                }
              >
                {({ isActive }) => (
                  <>
                    <span className={cn('flex h-7 w-11 items-center justify-center rounded-full', isActive && 'bg-primary-soft text-primary shadow-[0_0_0_1px_var(--primary-soft)_inset]')}>
                      <Icon className="size-[1.125rem]" aria-hidden="true" strokeWidth={isActive ? 2.1 : 1.75} />
                    </span>
                    {label}
                  </>
                )}
              </NavLink>
            ))}
            {/* Kept from the previous shell: one-tap switch to the member app. */}
            <NavLink
              to="/dashboard"
              className="flex flex-col items-center justify-center gap-1 text-[0.625rem] font-medium tracking-[0.02em] text-subtle-foreground transition-colors"
            >
              <span className="flex h-7 w-11 items-center justify-center rounded-full"><UserRound className="size-[1.125rem]" aria-hidden="true" strokeWidth={1.75} /></span>
              User
            </NavLink>
            <button
              type="button"
              onClick={() => setMoreOpen(true)}
              className="flex flex-col items-center justify-center gap-1 text-[0.625rem] font-medium tracking-[0.02em] text-subtle-foreground"
            >
              <span className="flex h-7 w-11 items-center justify-center rounded-full"><MoreHorizontal className="size-[1.125rem]" aria-hidden="true" /></span>
              More
            </button>
          </div>
        </nav>

        <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
          <SheetContent side="left" className="gap-0 p-0">
            <div className="flex items-center gap-3 px-6 pt-6 pb-7">
              <LogoMark size={32} />
              <div className="min-w-0">
                <SheetTitle className="font-display text-base font-medium tracking-[-0.01em]">Admin console</SheetTitle>
                <SheetDescription className="text-xs">All admin destinations</SheetDescription>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto px-3.5 pb-4">
              <Groups onNavigate={close} />
            </div>
            <FooterActions onLogout={() => { close(); logout(); }} onNavigate={close} />
          </SheetContent>
        </Sheet>
      </div>
    </TooltipProvider>
  );
}
