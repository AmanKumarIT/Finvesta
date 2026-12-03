import { useState, useCallback, useEffect, memo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  ArrowLeft, ArrowRight, Eye, EyeOff, Gift, Loader2, Lock, Mail, ShieldCheck, Smartphone, User,
  Wallet, LineChart, Network,
} from 'lucide-react';
import { useAuth } from '../features/auth/AuthProvider';
import api from '../lib/api';
import { Field, useCoreTheme } from '@/components/system';
import AuthBackdrop from '@/components/system/auth-backdrop';
import AuthShowcase from '@/components/system/auth-showcase';
import { PvCoin } from '@/components/system/pv-coin';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';

const FIELD_ICONS = {
  full_name: User,
  email: Mail,
  phone: Smartphone,
  referral_code: Gift,
};

// What the member portal does — a plain description, no figures or claims.
const PORTAL_POINTS = [
  { icon: Wallet, title: 'Deposits & wallet', text: 'Every top-up, balance and withdrawal request kept in one ledger.' },
  { icon: LineChart, title: 'ROI cycles', text: 'Daily ROI credits and the progress of each running cycle.' },
  { icon: Network, title: 'Referral network', text: 'Your directs, level income and referral activity.' },
];

function Register() {
  const [form, setForm] = useState({
    full_name: '',
    email: '',
    phone: '',
    referral_code: '',
    password: '',
    confirmPassword: '',
  });
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [referredBy, setReferredBy] = useState(null);
  const { register } = useAuth();
  useCoreTheme(false);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  useEffect(() => {
    const refCode = searchParams.get('ref');
    if (refCode) {
      setForm(prev => ({ ...prev, referral_code: refCode }));
      api.get(`/auth/lookup-referral/${encodeURIComponent(refCode)}`)
        .then(res => setReferredBy(res.data.full_name))
        .catch(() => setReferredBy(null));
    }
  }, [searchParams]);

  const handleChange = useCallback((e) => {
    setForm({ ...form, [e.target.name]: e.target.value });
  }, [form]);

  const handleSubmit = useCallback(async (e) => {
    e.preventDefault();
    if (form.password !== form.confirmPassword) {
      return toast.error('Passwords do not match');
    }
    if (form.password.length < 6) {
      return toast.error('Password must be at least 6 characters');
    }

    setLoading(true);
    try {
      await register({
        full_name: form.full_name,
        email: form.email,
        phone: form.phone,
        password: form.password,
        referral_code: form.referral_code || undefined,
      });
      toast.success('Account created successfully!');
      navigate('/dashboard');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Registration failed');
    } finally {
      setLoading(false);
    }
  }, [form, register, navigate]);

  const handleTogglePassword = useCallback(() => {
    setShowPassword(!showPassword);
  }, [showPassword]);

  const fields = [
    { name: 'full_name', label: 'Full Name', icon: 'person', type: 'text', placeholder: 'Enter your full name', autoComplete: 'name', autoCapitalize: 'words' },
    { name: 'email', label: 'Email Address', icon: 'mail', type: 'email', placeholder: 'name@example.com', autoComplete: 'email', inputMode: 'email', autoCapitalize: 'off', spellCheck: false },
    { name: 'phone', label: 'Phone Number', icon: 'smartphone', type: 'tel', placeholder: 'e.g. 98765 43210', autoComplete: 'tel', inputMode: 'tel' },
    { name: 'referral_code', label: referredBy ? `Referral Code (Referred by ${referredBy})` : 'Referral Code (Optional)', icon: 'card_giftcard', type: 'text', placeholder: 'e.g. TFG20001', required: false, autoComplete: 'off', autoCapitalize: 'characters' },
  ];

  return (
    <div className="relative min-h-dvh overflow-x-clip">
      <AuthBackdrop />

      <div className="relative z-10 grid min-h-dvh lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <AuthShowcase
          eyebrow="Open an account"
          headline="Every record, in one place."
          text="Create your member account to manage deposits, follow ROI credits and keep track of your referral network from one place."
          points={PORTAL_POINTS}
        />

        <main className="safe-pt safe-pb flex min-w-0 flex-col">
          {/* Top bar — back to sign in */}
          <div className="sticky top-0 z-20 border-b border-border bg-background/85 px-2 py-2 backdrop-blur-md sm:px-6 lg:static lg:border-b-0 lg:bg-transparent lg:pt-8 lg:backdrop-blur-none">
            {/* Inner row shares the form column's width so the back link lines up with the card. */}
            <div className="mx-auto flex w-full max-w-[520px] items-center gap-2 sm:-translate-x-3">
              <Button asChild variant="ghost" size="icon" className="size-11 shrink-0">
                <Link to="/login" aria-label="Back to sign in">
                  <ArrowLeft className="size-5" aria-hidden="true" />
                </Link>
              </Button>
              <h2 className="flex-1 pr-11 text-center text-sm font-semibold tracking-tight text-foreground sm:pr-0 sm:text-left sm:font-medium sm:text-muted-foreground">
                Create Account
              </h2>
            </div>
          </div>

          <div className="flex flex-1 flex-col items-center justify-center px-5 pt-8 pb-16 sm:px-8 lg:pt-4">
            <BlurFade className="w-full max-w-[520px]">
              {/* Compact brand header (mobile / tablet) */}
              <div className="mb-8 flex items-center gap-5 lg:block">
                <PvCoin size={56} speed={7} glow className="lg:hidden" />
                <div className="min-w-0">
                  <h1 className="font-display text-[1.625rem] leading-[1.15] font-medium tracking-[-0.02em] text-foreground sm:text-[1.875rem]">
                    Join the future.
                  </h1>
                  <p className="mt-2 text-sm text-muted-foreground">Start your premium investment journey today.</p>
                </div>
              </div>

              <div className="surface-hero p-6 sm:p-8">
                <form onSubmit={handleSubmit} className="space-y-5">
                  <div className="grid gap-5 sm:grid-cols-2">
                    {fields.map((field) => {
                      const Icon = FIELD_ICONS[field.name];
                      const id = `register-${field.name}`;
                      const wide = field.name === 'full_name' || field.name === 'referral_code';
                      return (
                        <Field
                          key={field.name}
                          label={field.label}
                          htmlFor={id}
                          className={wide ? 'sm:col-span-2' : undefined}
                        >
                          <div className="relative">
                            <Icon className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                            <Input
                              id={id}
                              type={field.type}
                              name={field.name}
                              value={form[field.name]}
                              onChange={handleChange}
                              className="h-11 scroll-mt-28 pl-10 user-invalid:border-destructive"
                              placeholder={field.placeholder}
                              required={field.required !== false}
                              autoComplete={field.autoComplete}
                              inputMode={field.inputMode}
                              autoCapitalize={field.autoCapitalize}
                              spellCheck={field.spellCheck}
                            />
                          </div>
                        </Field>
                      );
                    })}
                  </div>

                  <div className="border-t border-border pt-6">
                    <div className="grid gap-5 sm:grid-cols-2">
                      <Field label="Password" htmlFor="register-password">
                        <div className="relative">
                          <Lock className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                          <Input
                            id="register-password"
                            type={showPassword ? 'text' : 'password'}
                            name="password"
                            value={form.password}
                            onChange={handleChange}
                            className="h-11 scroll-mt-28 pr-12 pl-10 user-invalid:border-destructive"
                            placeholder="••••••••"
                            required
                            autoComplete="new-password"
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

                      <Field label="Confirm Password" htmlFor="register-confirm-password">
                        <div className="relative">
                          <ShieldCheck className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
                          <Input
                            id="register-confirm-password"
                            type="password"
                            name="confirmPassword"
                            value={form.confirmPassword}
                            onChange={handleChange}
                            className="h-11 scroll-mt-28 pl-10 user-invalid:border-destructive"
                            placeholder="••••••••"
                            required
                            autoComplete="new-password"
                          />
                        </div>
                      </Field>
                    </div>
                  </div>

                  <Button type="submit" size="lg" disabled={loading} className="mt-3 w-full">
                    {loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                    <span>{loading ? 'Creating...' : 'Register Account'}</span>
                    {!loading && <ArrowRight aria-hidden="true" />}
                  </Button>

                  <p className="pt-1 text-center text-sm text-muted-foreground">
                    Already have an account?{' '}
                    <Link to="/login" className="font-semibold text-primary underline-offset-4 hover:underline">Sign In</Link>
                  </p>
                </form>
              </div>
            </BlurFade>
          </div>
        </main>
      </div>
    </div>
  );
}

export default memo(Register);
