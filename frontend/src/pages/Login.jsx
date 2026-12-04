import { useState, useCallback, memo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  ArrowRight, AtSign, Eye, EyeOff, Loader2, Lock, ShieldCheck, Wallet, Network, LineChart,
} from 'lucide-react';
import { useAuth } from '../features/auth/AuthProvider';
import { Field, useCoreTheme } from '@/components/system';
import AuthBackdrop from '@/components/system/auth-backdrop';
import AuthShowcase from '@/components/system/auth-showcase';
import { CoinStage } from '@/components/system/pv-coin';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';

// What the member portal does — a plain description, no figures or claims.
const PORTAL_POINTS = [
  { icon: Wallet, title: 'Deposits & wallet', text: 'See every top-up, balance and withdrawal request in one ledger.' },
  { icon: LineChart, title: 'ROI cycles', text: 'Follow daily ROI credits and the progress of each running cycle.' },
  { icon: Network, title: 'Referral network', text: 'Track your directs, level income and referral activity.' },
];

function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const { login } = useAuth();
  useCoreTheme(false);
  const navigate = useNavigate();

  const handleSubmit = useCallback(async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const user = await login({ email, password });
      toast.success('Welcome back!');
      navigate(user.role === 'admin' ? '/admin' : '/dashboard');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Login failed');
    } finally {
      setLoading(false);
    }
  }, [login, email, password, navigate]);

  const handleTogglePassword = useCallback(() => {
    setShowPassword(!showPassword);
  }, [showPassword]);

  return (
    <div className="relative min-h-dvh overflow-x-clip">
      <AuthBackdrop />

      <div className="safe-pt safe-pb relative z-10 grid min-h-dvh lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <AuthShowcase
          eyebrow="Member portal"
          headline="Your account, clearly accounted for."
          text="Sign in to view your deposits, ROI credits, referral income and withdrawals — the same records, presented plainly."
          points={PORTAL_POINTS}
        />

        <main className="flex min-w-0 flex-col items-center justify-center px-5 py-10 sm:px-8">
          <BlurFade className="w-full max-w-[400px]">
            {/* Compact brand header (mobile / tablet) */}
            <div className="mb-8 flex flex-col items-center text-center lg:items-start lg:text-left">
              <CoinStage size={104} className="-mt-6 mb-1 lg:hidden" />
              <p className="eyebrow mb-2.5 !text-primary">Finevestaa</p>
              <h1 className="font-display text-[1.625rem] leading-[1.15] font-medium tracking-[-0.02em] text-foreground sm:text-[1.875rem]">
                Welcome Back
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">Secure access to your investment portfolio</p>
            </div>

            <div className="surface-hero p-6 sm:p-8">
              <form onSubmit={handleSubmit} className="space-y-5">
                <Field label="Email" htmlFor="login-email">
                  <div className="relative">
                    <AtSign className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                    <Input
                      id="login-email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="h-11 pl-10 user-invalid:border-destructive"
                      placeholder="name@example.com"
                      required
                      autoComplete="email"
                      inputMode="email"
                      autoCapitalize="off"
                      spellCheck="false"
                    />
                  </div>
                </Field>

                <Field label="Password" htmlFor="login-password">
                  <div className="relative">
                    <Lock className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                    <Input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="h-11 pr-12 pl-10 user-invalid:border-destructive"
                      placeholder="••••••••"
                      required
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      onClick={handleTogglePassword}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute top-1/2 right-1 flex size-10 -translate-y-1/2 items-center justify-center rounded-md text-subtle-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
                    >
                      {showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                    </button>
                  </div>
                </Field>

                <Button type="submit" size="lg" disabled={loading} className="mt-3 w-full">
                  {loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  <span>{loading ? 'Signing in...' : 'Sign In'}</span>
                  {!loading && <ArrowRight aria-hidden="true" />}
                </Button>
              </form>
            </div>

            <p className="mt-7 text-center text-sm text-muted-foreground">
              New to ROI Platform?{' '}
              <Link to="/register" className="ml-1 font-semibold text-primary underline-offset-4 hover:underline">
                Create Account
              </Link>
            </p>

            <div className="mt-9 flex items-center justify-center gap-2 text-subtle-foreground">
              <ShieldCheck className="size-3" aria-hidden="true" />
              <span className="text-[0.625rem] font-semibold tracking-[0.16em] uppercase">Bank-Grade AES-256 Encryption</span>
            </div>
          </BlurFade>
        </main>
      </div>
    </div>
  );
}

export default memo(Login);
