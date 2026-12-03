import { useState } from 'react';
import { Banknote, ReceiptText, Wallet } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Page, PageHeader } from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import AdminWithdrawals from './AdminWithdrawals';
import AdminInvestments from './AdminInvestments';
import AdminBills from './AdminBills';

// Every queue where an admin looks at something a member sent and says yes or
// no lives here. Shopping bills are the third: same shape as the other two
// (list, status filter, image, approve/reject with a note), so they belong in
// this container rather than on a route of their own.
const TABS = [
  { key: 'withdrawals', label: 'Withdrawals', icon: Wallet },
  { key: 'investments', label: 'Investments', icon: Banknote },
  { key: 'bills', label: 'Bills', icon: ReceiptText },
];

const DESCRIPTIONS = {
  withdrawals: 'Review member payout requests and pay them to the UPI on file.',
  investments: 'Check each payment screenshot and credit the verified amount.',
  bills: 'Read each shopping bill and record the amount you can verify.',
};

/** Queue switcher: equal thirds on phones (fits 360px), compact inline from sm. */
function QueueTabs({ value, onChange }) {
  const onKeyDown = (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const idx = TABS.findIndex((t) => t.key === value);
    const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
    onChange(TABS[next].key);
    e.currentTarget.querySelectorAll('[role="tab"]')[next]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Request type"
      onKeyDown={onKeyDown}
      className="grid w-full grid-cols-3 gap-1 rounded-xl border border-border bg-inset p-1 sm:inline-grid sm:w-auto"
    >
      {TABS.map((tab) => {
        const active = tab.key === value;
        const Icon = tab.icon;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(tab.key)}
            className={cn(
              'flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-4 sm:text-sm',
              active
                ? 'border-border-strong bg-elevated text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className="size-4 shrink-0 max-[379px]:hidden" aria-hidden="true" />
            <span className="truncate">{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export default function AdminRequests() {
  const [activeTab, setActiveTab] = useState('withdrawals');

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Review queues"
          title="Requests"
          description={DESCRIPTIONS[activeTab]}
        />

        {/* Queue switcher */}
        <div className="mb-6 sm:mb-8">
          <QueueTabs value={activeTab} onChange={setActiveTab} />
        </div>
      </BlurFade>

      <div className="min-w-0">
        {activeTab === 'withdrawals' && <AdminWithdrawals />}
        {activeTab === 'investments' && <AdminInvestments />}
        {activeTab === 'bills' && <AdminBills />}
      </div>
    </Page>
  );
}
