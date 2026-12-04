import { Outlet, NavLink, Link, useNavigate, useLocation } from 'react-router-dom';
import { useState, useEffect, useRef, Suspense } from 'react';
import {
  LayoutDashboard, TrendingUp, Wallet, Users, ReceiptText, RefreshCcw, ShieldCheck,
  UserRound, LogOut, Menu, Crown, ArrowUpRight, Network, Loader2,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { useAuth } from '../features/auth/AuthProvider';
import api from '../lib/api';
import PromotionModal from './PromotionModal';
import IncomeReactivationModal from './IncomeReactivationModal';
import { LogoMark, Wordmark, RouteFallback, useCoreTheme } from '@/components/system';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// One Future Nova popup per login: every login issues a new token, so keying
// the "seen" marker to the token re-shows it on the next login but not on
// every page change within the same one.
const NOVA_SEEN_KEY = 'nova_popup_seen_token';
const currentToken = () => sessionStorage.getItem('token') || localStorage.getItem('token') || '';

// Sessions cached before the login payload carried is_core_member lack it,
// which leaves full-screen routes (the network canvas) without the Noir theme
// on a direct load. Patch the cached user from the profile we already fetched.
function syncCachedCoreFlag(profile) {
  for (const store of [sessionStorage, localStorage]) {
    try {
      const raw = store.getItem('user');
      if (!raw) continue;
      const cached = JSON.parse(raw);
      if (cached && cached.id === profile.id && cached.is_core_member !== profile.is_core_member) {
        store.setItem('user', JSON.stringify({ ...cached, is_core_member: profile.is_core_member, core_member_since: profile.core_member_since }));
      }
    } catch { /* ignore malformed or blocked storage */ }
  }
}

// Bottom bar keeps the original five destinations, in the original order.
const PRIMARY_NAV = [
  { to: '/dashboard', label: 'Home', icon: LayoutDashboard },
  { to: '/investments', label: 'Invest', icon: TrendingUp },
  { to: '/wallet', label: 'Wallet', icon: Wallet },
  { to: '/referrals', label: 'Network', icon: Users },
  { to: '/transactions', label: 'History', icon: ReceiptText },
];

// Full destination list for the sidebar and the mobile menu.
const NAV_GROUPS = [
  {
    label: 'Overview',
    items: [
      { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { to: '/wallet', label: 'Wallet', icon: Wallet },
      { to: '/transactions', label: 'Transactions', icon: ReceiptText },
    ],
  },
  {
    label: 'Portfolio',
    items: [
      { to: '/investments', label: 'Investments', icon: TrendingUp },
      { to: '/roi-cycles', label: 'ROI cycles', icon: RefreshCcw },
      { to: '/activation', label: 'Activation', icon: ShieldCheck },
    ],
  },
  {
    label: 'Network',
    items: [
      { to: '/referrals', label: 'Referrals', icon: Users },
      { to: '/referrals/canvas', label: 'Network canvas', icon: Network },
    ],
  },
  {
    label: 'Account',
    items: [{ to: '/profile', label: 'Profile', icon: UserRound }],
  },
];

function SideNavItem({ item, onNavigate }) {
  const Icon = item.icon;
  return (
    <NavLink
      to={item.to}
      end={item.to === '/referrals'}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          'group relative flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors lg:h-9',
          isActive
            ? 'bg-primary-soft text-foreground shadow-[0_0_0_1px_var(--primary-soft)_inset]'
            : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && <span className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-full bg-gold-metal" aria-hidden="true" />}
          <Icon className={cn('size-4 shrink-0', isActive ? 'text-primary' : '')} aria-hidden="true" />
          <span className="truncate">{item.label}</span>
        </>
      )}
    </NavLink>
  );
}

function NavGroups({ onNavigate }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-7">
      {NAV_GROUPS.map((group) => (
        <div key={group.label}>
          <p className="mb-2.5 px-3 text-[0.625rem] font-semibold tracking-[0.18em] text-subtle-foreground uppercase">{group.label}</p>
          <div className="flex flex-col gap-0.5">
            {group.items.map((item) => <SideNavItem key={item.to} item={item} onNavigate={onNavigate} />)}
          </div>
        </div>
      ))}
    </nav>
  );
}

function MemberBadge({ isCore }) {
  return isCore ? (
    <span className="inline-flex items-center gap-1 text-[0.625rem] font-semibold tracking-[0.18em] text-primary uppercase">
      <Crown className="size-3" aria-hidden="true" /> Core Member
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-[0.625rem] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
      <span className="size-1.5 rounded-full bg-success" aria-hidden="true" /> Premium
    </span>
  );
}

function UserCard({ user, isCore, onLogout }) {
  const initials = (user?.name || user?.full_name || user?.email || 'U').trim().slice(0, 1).toUpperCase();
  return (
    <div className="rounded-xl border border-border bg-elevated/50 p-3.5">
      <Link to="/profile" className="flex min-w-0 items-center gap-3 rounded-lg">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
            isCore ? 'bg-gold-metal text-primary-foreground shadow-gold' : 'border border-border-gold bg-primary-soft text-primary',
          )}
          aria-hidden="true"
        >
          {isCore ? <Crown className="size-4" /> : initials}
        </span>
        <span className="min-w-0 flex-1">
          <span className="mb-0.5 block truncate text-sm font-semibold text-foreground">{user?.name || user?.full_name || 'My account'}</span>
          <MemberBadge isCore={isCore} />
        </span>
      </Link>
      <Button variant="ghost" size="sm" onClick={onLogout} className="mt-3 w-full justify-start text-muted-foreground">
        <LogOut /> Sign out
      </Button>
    </div>
  );
}

/** Core-member elevation reveal. Same trigger, staging and dismissal API call as before. */
function CoreCongrats({ stage, dismissing, onDismiss }) {
  const reduce = useReducedMotion();
  const fade = (delay = 0) => ({
    initial: reduce ? false : { opacity: 0, y: 12 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: 0.6, delay, ease: [0.22, 1, 0.36, 1] },
  });
  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        className="overflow-hidden border-primary/25 bg-background text-center sm:max-w-md"
      >
        {/* Slow golden sweep behind the content. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
          <div
            className="size-[180%] opacity-60"
            style={{
              background: 'conic-gradient(from 0deg, transparent 0deg, var(--primary-soft) 20deg, transparent 50deg, transparent 120deg, var(--primary-soft) 150deg, transparent 190deg, transparent 260deg, var(--primary-soft) 290deg, transparent 330deg)',
              animation: reduce ? 'none' : 'fv-rays 30s linear infinite',
            }}
          />
        </div>
        <div className="relative flex flex-col items-center px-2 pt-6 pb-2">
          {stage >= 2 && (
            <motion.div {...fade(0)} className="mb-6 flex size-20 items-center justify-center rounded-full border border-primary/30 bg-elevated shadow-[0_0_48px_var(--primary-soft)]">
              <Crown className="size-9 text-primary" aria-hidden="true" />
            </motion.div>
          )}
          {stage >= 3 && (
            <>
              <motion.div {...fade(0)}>
                <DialogTitle className="text-gold font-display text-3xl font-medium tracking-[-0.02em]">Congratulations</DialogTitle>
              </motion.div>
              <motion.div {...fade(0.15)} className="mt-3 flex flex-col items-center">
                <DialogDescription className="text-sm text-muted-foreground">You have been elevated to</DialogDescription>
                <span className="mt-3 inline-flex items-center gap-2 rounded-full border border-primary/30 bg-elevated px-4 py-2 text-xs font-semibold tracking-[0.2em] text-primary-hover uppercase">
                  <Crown className="size-3.5" aria-hidden="true" /> Core Member
                </span>
                <p className="mt-5 max-w-xs text-sm leading-relaxed text-subtle-foreground">
                  Welcome to an exclusive experience crafted for the elite. Your interface has been transformed with a premium core theme.
                </p>
              </motion.div>
            </>
          )}
          {stage >= 4 && (
            <motion.div {...fade(0.1)} className="mt-7 w-full">
              <Button
                size="lg"
                onClick={onDismiss}
                disabled={dismissing}
                className="w-full"
              >
                {dismissing ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {dismissing ? 'Loading...' : 'Enter Experience'}
              </Button>
            </motion.div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function Layout() {
  const { user, logout, refreshProfile } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const reduce = useReducedMotion();
  const [isCore, setIsCore] = useState(user?.is_core_member || false);
  const [showCongrats, setShowCongrats] = useState(false);
  const [congratsStage, setCongratsStage] = useState(0); // 0=hidden, 1=rays, 2=crown, 3=text, 4=full
  const [dismissing, setDismissing] = useState(false);
  const timeoutsRef = useRef([]);
  const [promotion, setPromotion] = useState(null);
  const [novaStatus, setNovaStatus] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const token = currentToken();
    if (user?.role === 'admin') return;
    if (!token || sessionStorage.getItem(NOVA_SEEN_KEY) === token) return;
    let active = true;
    api.get('/withdrawals/reactivation-status')
      .then(({ data }) => {
        if (active && data && data.allowed === false) setNovaStatus(data);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const closeNovaPopup = () => {
    try { sessionStorage.setItem(NOVA_SEEN_KEY, currentToken()); } catch { /* ignore */ }
    setNovaStatus(null);
  };

  useEffect(() => {
    let active = true;
    api.get('/auth/profile')
      .then(({ data }) => {
        if (!active) return;
        setIsCore(data.is_core_member || false);
        syncCachedCoreFlag(data);
        if (data.is_core_member && !data.core_congratulated) {
          setShowCongrats(true);
          timeoutsRef.current = [
            setTimeout(() => active && setCongratsStage(1), 100),
            setTimeout(() => active && setCongratsStage(2), 500),
            setTimeout(() => active && setCongratsStage(3), 1200),
            setTimeout(() => active && setCongratsStage(4), 1800),
          ];
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      timeoutsRef.current.forEach(clearTimeout);
      timeoutsRef.current.length = 0;
    };
  }, []);

  useEffect(() => {
    if (showCongrats) return;
    let active = true;
    api.get('/promotions/today')
      .then(({ data }) => {
        if (active && data?.data) setPromotion(data.data);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [showCongrats]);

  // Core theme lives on <html> so portalled dialogs and sheets inherit it.
  // It is deliberately left in place when this shell unmounts so the
  // full-screen network canvas keeps it; AdminLayout and the auth pages
  // clear it via useCoreTheme(false).
  useCoreTheme(isCore);

  const dismissCongrats = async () => {
    setDismissing(true);
    try {
      await api.post('/auth/core-congratulated');
      await refreshProfile();
    } catch (e) {
      // Still dismiss even if API fails
    }
    setTimeout(() => {
      setShowCongrats(false);
      setCongratsStage(0);
      setDismissing(false);
    }, 400);
  };

  const closeMenu = () => setMenuOpen(false);

  return (
    <div className="min-h-dvh">
      {showCongrats && congratsStage >= 1 && (
        <CoreCongrats stage={congratsStage} dismissing={dismissing} onDismiss={dismissCongrats} />
      )}

      {/* ── Desktop sidebar ─────────────────────────────────────────── */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[var(--sidebar-w)] flex-col border-r border-border bg-surface/55 backdrop-blur-xl lg:flex">
        <Link to="/dashboard" className="flex items-center gap-3 px-6 pt-7 pb-9">
          <LogoMark size={34} />
          <Wordmark subtitle={isCore ? 'Core Member' : 'Member'} />
        </Link>
        <div className="flex-1 overflow-y-auto px-3.5">
          <NavGroups />
          {user?.role === 'admin' && (
            <Link
              to="/admin"
              className="mt-7 flex h-9 items-center justify-between rounded-lg border border-border px-3 text-sm font-medium text-muted-foreground transition-colors hover:border-border-gold hover:text-foreground"
            >
              Admin console <ArrowUpRight className="size-4" aria-hidden="true" />
            </Link>
          )}
        </div>
        <div className="p-3.5">
          <UserCard user={user} isCore={isCore} onLogout={logout} />
        </div>
      </aside>

      {/* ── Mobile / tablet top bar ─────────────────────────────────── */}
      <header className="safe-pt sticky top-0 z-40 border-b border-border bg-background/80 backdrop-blur-xl lg:hidden">
        <div className="flex h-[var(--header-h)] items-center justify-between gap-3 px-5">
          <Link to="/dashboard" className="flex min-w-0 items-center gap-3">
            <LogoMark size={30} />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-display text-base leading-tight font-medium tracking-[-0.01em]">Finevestaa</span>
              <MemberBadge isCore={isCore} />
            </span>
          </Link>
          <div className="flex shrink-0 items-center gap-1">
            {user?.role === 'admin' && (
              <Button asChild variant="outline" size="sm">
                <Link to="/admin">Admin <ArrowUpRight aria-hidden="true" /></Link>
              </Button>
            )}
            <Button variant="ghost" size="icon" aria-label="Profile" onClick={() => navigate('/profile')}>
              {isCore ? <Crown className="text-primary" /> : <UserRound />}
            </Button>
            <Button variant="ghost" size="icon" aria-label="Open menu" onClick={() => setMenuOpen(true)}>
              <Menu />
            </Button>
          </div>
        </div>
      </header>

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-[86%] max-w-xs gap-0 p-0">
          <div className="flex items-center gap-3 px-6 pt-6 pb-7">
            <LogoMark size={32} />
            <div className="min-w-0">
              <SheetTitle className="truncate font-display text-base font-medium tracking-[-0.01em]">Finevestaa</SheetTitle>
              <SheetDescription className="sr-only">All destinations</SheetDescription>
              <MemberBadge isCore={isCore} />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-3.5">
            <NavGroups onNavigate={closeMenu} />
          </div>
          <div className="p-3.5">
            <UserCard user={user} isCore={isCore} onLogout={() => { closeMenu(); logout(); }} />
          </div>
        </SheetContent>
      </Sheet>

      {/* ── Content ─────────────────────────────────────────────────── */}
      <main className="pb-nav lg:pb-10 lg:pl-[var(--sidebar-w)]">
        <motion.div
            key={location.pathname}
            initial={reduce ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            <Suspense fallback={<RouteFallback />}>
              <Outlet />
            </Suspense>
        </motion.div>
      </main>

      {/* ── Mobile bottom navigation ────────────────────────────────── */}
      <nav
        aria-label="Primary"
        className="safe-pb fixed inset-x-0 bottom-0 z-40 border-t border-border bg-surface/85 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid h-[var(--bottom-nav-h)] max-w-xl grid-cols-5 px-1">
          {PRIMARY_NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  'relative flex flex-col items-center justify-center gap-1 rounded-lg text-[0.625rem] font-medium tracking-[0.02em] transition-colors',
                  isActive ? 'text-foreground' : 'text-subtle-foreground hover:text-muted-foreground',
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span className={cn('flex h-7 w-12 items-center justify-center rounded-full transition-colors', isActive && 'bg-primary-soft text-primary shadow-[0_0_0_1px_var(--primary-soft)_inset]')}>
                    <Icon className="size-[1.125rem]" aria-hidden="true" strokeWidth={isActive ? 2.1 : 1.75} />
                  </span>
                  {label}
                </>
              )}
            </NavLink>
          ))}
        </div>
      </nav>

      {novaStatus && !showCongrats && (
        <IncomeReactivationModal status={novaStatus} onClose={closeNovaPopup} />
      )}

      {promotion && !showCongrats && !novaStatus && (
        <PromotionModal promotion={promotion} onClose={() => setPromotion(null)} />
      )}
    </div>
  );
}
