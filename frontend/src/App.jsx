import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import { Toaster } from 'react-hot-toast';
import { AuthProvider, useAuth } from './features/auth/AuthProvider';
import { CoinLoader } from './components/system/pv-coin';

// Motion + tooltip providers load lazily, beside the first route chunk.
const MotionShell = lazy(() => import('./components/system/motion-shell'));
const Login = lazy(() => import('./pages/Login'));
const Register = lazy(() => import('./pages/Register'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Profile = lazy(() => import('./pages/Profile'));
const Referrals = lazy(() => import('./pages/Referrals'));
const Layout = lazy(() => import('./components/Layout'));
const AdminLayout = lazy(() => import('./components/AdminLayout'));

const Investments = lazy(() => import('./pages/Investments'));
const RoiCycles = lazy(() => import('./pages/RoiCycles'));
const Activation = lazy(() => import('./pages/Activation'));
// Presenter control panel. Built into the DEMO deployment only (VITE_DEMO=true),
// so the production bundle carries neither the route nor the chunk.
const DEMO_BUILD = import.meta.env.VITE_DEMO === 'true';
const DemoPanel = DEMO_BUILD ? lazy(() => import('./pages/DemoPanel')) : null;
const Wallet = lazy(() => import('./pages/Wallet'));
const Transactions = lazy(() => import('./pages/Transactions'));
const InfiniteReferralTree = lazy(() => import('./pages/InfiniteReferralTree'));

const AdminDashboard = lazy(() => import('./pages/admin/AdminDashboard'));
const AdminUsers = lazy(() => import('./pages/admin/AdminUsers'));
const AdminUserFinancials = lazy(() => import('./pages/admin/AdminUserFinancials'));
const AdminRequests = lazy(() => import('./pages/admin/AdminRequests'));
const AdminPaymentSettings = lazy(() => import('./pages/admin/AdminPaymentSettings'));
const AdminTransactions = lazy(() => import('./pages/admin/AdminTransactions'));
const AdminPromotions = lazy(() => import('./pages/admin/AdminPromotions'));
const AdminExports = lazy(() => import('./pages/admin/AdminExports'));
const AdminAnalytics = lazy(() => import('./pages/admin/AdminAnalytics'));
const AdminWithdrawalExemptions = lazy(() => import('./pages/admin/AdminWithdrawalExemptions'));

// Route-level fallback: the PV coin, centred where the first-paint splash in
// index.html shows it, so the two read as one loader.
const LoadingFallback = () => (
  <div className="flex h-dvh items-center justify-center">
    <CoinLoader />
  </div>
);

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <LoadingFallback />;
  if (!user) return <Navigate to="/login" />;
  return children;
}

function AdminRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <LoadingFallback />;
  if (!user || user.role !== 'admin') return <Navigate to="/login" />;
  return children;
}

function AppRoutes() {
  const { user } = useAuth();

  return (
    <Routes>
      {/* Presenter control surface for the demo deployment. Deliberately
          OUTSIDE the member Layout and unauthenticated (it is gated by the
          demo key instead), so it cannot be mistaken for part of the product.
          In production the /api/demo routes do not exist, so this page can
          load but can do nothing at all. */}
      {DEMO_BUILD && (
        <Route path="/demo" element={<Suspense fallback={<LoadingFallback />}><DemoPanel /></Suspense>} />
      )}
      <Route path="/login" element={user ? <Navigate to={user.role === 'admin' ? '/admin' : '/dashboard'} /> : <Suspense fallback={<LoadingFallback />}><Login /></Suspense>} />
      <Route path="/register" element={user ? <Navigate to="/dashboard" /> : <Suspense fallback={<LoadingFallback />}><Register /></Suspense>} />

      <Route path="/" element={<ProtectedRoute><Suspense fallback={<LoadingFallback />}><Layout /></Suspense></ProtectedRoute>}>
        <Route index element={<Navigate to="/dashboard" />} />
        <Route path="dashboard" element={<Suspense fallback={<LoadingFallback />}><Dashboard /></Suspense>} />
        <Route path="profile" element={<Suspense fallback={<LoadingFallback />}><Profile /></Suspense>} />
        <Route path="investments" element={<Suspense fallback={<LoadingFallback />}><Investments /></Suspense>} />
        <Route path="roi-cycles" element={<Suspense fallback={<LoadingFallback />}><RoiCycles /></Suspense>} />
        <Route path="wallet" element={<Suspense fallback={<LoadingFallback />}><Wallet /></Suspense>} />
        <Route path="activation" element={<Suspense fallback={<LoadingFallback />}><Activation /></Suspense>} />
        <Route path="referrals" element={<Suspense fallback={<LoadingFallback />}><Referrals /></Suspense>} />
        <Route path="team-turnover" element={<Navigate to="/referrals?view=turnover" replace />} />
        <Route path="transactions" element={<Suspense fallback={<LoadingFallback />}><Transactions /></Suspense>} />
      </Route>

      {/* Infinite Canvas Route - Lazy Loaded */}
      <Route path="/referrals/canvas" element={<ProtectedRoute><Suspense fallback={<LoadingFallback />}><InfiniteReferralTree /></Suspense></ProtectedRoute>} />

      <Route path="/admin" element={<AdminRoute><AdminLayout /></AdminRoute>}>
        <Route index element={<Suspense fallback={<LoadingFallback />}><AdminDashboard /></Suspense>} />
        <Route path="users" element={<Suspense fallback={<LoadingFallback />}><AdminUsers /></Suspense>} />
        <Route path="users/:userId/financials" element={<Suspense fallback={<LoadingFallback />}><AdminUserFinancials /></Suspense>} />
        <Route path="requests" element={<Suspense fallback={<LoadingFallback />}><AdminRequests /></Suspense>} />
        <Route path="payment-settings" element={<Suspense fallback={<LoadingFallback />}><AdminPaymentSettings /></Suspense>} />
        <Route path="analytics" element={<Suspense fallback={<LoadingFallback />}><AdminAnalytics /></Suspense>} />
        <Route path="transactions" element={<Suspense fallback={<LoadingFallback />}><AdminTransactions /></Suspense>} />
        <Route path="promotions" element={<Suspense fallback={<LoadingFallback />}><AdminPromotions /></Suspense>} />
        <Route path="exports" element={<Suspense fallback={<LoadingFallback />}><AdminExports /></Suspense>} />
        <Route path="withdrawal-exemptions" element={<Suspense fallback={<LoadingFallback />}><AdminWithdrawalExemptions /></Suspense>} />
      </Route>

      <Route path="*" element={<Navigate to="/login" />} />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<LoadingFallback />}>
        <MotionShell>
          <AuthProvider>
            <Toaster
              position="top-center"
              containerStyle={{ top: 'max(12px, env(safe-area-inset-top))' }}
              toastOptions={{
                duration: 3000,
                style: {
                  borderRadius: '12px',
                  fontSize: '13px',
                  fontWeight: 500,
                  padding: '10px 14px',
                  background: 'var(--overlay)',
                  color: 'var(--foreground)',
                  border: '1px solid var(--border-strong)',
                  boxShadow: 'var(--shadow-overlay)',
                },
                success: { iconTheme: { primary: 'var(--success)', secondary: 'var(--overlay)' } },
                error: { iconTheme: { primary: 'var(--danger)', secondary: 'var(--overlay)' } },
              }}
            />
            <AppRoutes />
          </AuthProvider>
        </MotionShell>
      </Suspense>
    </BrowserRouter>
  );
}
