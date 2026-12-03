import { useState, useEffect, useCallback } from 'react';
import {
  CalendarClock, CalendarX2, CheckCircle2, Eye, Flag, Hourglass, ImageIcon, Loader2,
  Megaphone, PauseCircle, Pause, Pencil, Play, Plus, RotateCcw, Trash2, Upload,
} from 'lucide-react';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import { cn } from '@/lib/utils';
import { Page, PageHeader, StatusBadge, EmptyState, Field } from '@/components/system';
import ConfirmDialog from '@/components/system/confirm-dialog';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import { formatDateTime } from '@/lib/dates';

const EMPTY_FORM = {
  id: null,
  title: '',
  description: '',
  link_url: '',
  cta_text: '',
  is_active: true,
  priority: 0,
  starts_at: '',
  ends_at: '',
};

function fmtDate(value) {
  if (!value) return '';
  try { return formatDateTime(value); } catch { return value; }
}

function toLocalInputValue(isoOrNull) {
  if (!isoOrNull) return '';
  const d = new Date(isoOrNull);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// phase → badge (icon + text, never colour-only)
const PHASE_BADGE = {
  live: { variant: 'success', icon: CheckCircle2 },
  scheduled: { variant: 'info', icon: CalendarClock },
  paused: { variant: 'neutral', icon: PauseCircle },
  expired: { variant: 'danger', icon: Hourglass },
};

export default function AdminPromotions() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState('');
  const [saving, setSaving] = useState(false);
  // Confirmation step for delete / reset views (replaces window.confirm;
  // cancel = do nothing, confirm = run the same request as before).
  const [confirm, setConfirm] = useState(null); // { kind: 'delete' | 'reset', p }
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmPending, setConfirmPending] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const { data } = await api.get('/admin/promotions');
      setItems(data?.data || []);
    } catch {
      toast.error('Failed to load promotions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setImageFile(null);
    setImagePreview('');
    setShowForm(true);
  };

  const openEdit = (p) => {
    setForm({
      id: p.id,
      title: p.title || '',
      description: p.description || '',
      link_url: p.link_url || '',
      cta_text: p.cta_text || '',
      is_active: Boolean(p.is_active),
      priority: p.priority || 0,
      starts_at: toLocalInputValue(p.starts_at),
      ends_at: toLocalInputValue(p.ends_at),
    });
    setImageFile(null);
    setImagePreview(p.image_url || '');
    setShowForm(true);
  };

  const handleImage = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setImageFile(file);
    setImagePreview(URL.createObjectURL(file));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.title.trim()) return toast.error('Title is required');
    if (!form.id && !imageFile) return toast.error('Poster image is required');

    setSaving(true);
    try {
      const fd = new FormData();
      fd.append('title', form.title.trim());
      if (form.description) fd.append('description', form.description);
      if (form.link_url) fd.append('link_url', form.link_url);
      if (form.cta_text) fd.append('cta_text', form.cta_text);
      fd.append('is_active', form.is_active ? 'true' : 'false');
      fd.append('priority', String(form.priority || 0));
      if (form.starts_at) fd.append('starts_at', new Date(form.starts_at).toISOString());
      if (form.ends_at) fd.append('ends_at', new Date(form.ends_at).toISOString());
      if (imageFile) fd.append('image', imageFile);

      if (form.id) {
        await api.patch(`/admin/promotions/${form.id}`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
        toast.success('Promotion updated');
      } else {
        await api.post('/admin/promotions', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
        toast.success('Promotion created');
      }
      setShowForm(false);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (p) => {
    try {
      await api.patch(`/admin/promotions/${p.id}`, { is_active: !p.is_active }, { headers: { 'Content-Type': 'application/json' } });
      toast.success(p.is_active ? 'Paused' : 'Activated');
      load();
    } catch {
      toast.error('Toggle failed');
    }
  };

  const handleDelete = (p) => {
    setConfirm({ kind: 'delete', p });
    setConfirmOpen(true);
  };

  const doDelete = async (p) => {
    try {
      await api.delete(`/admin/promotions/${p.id}`);
      toast.success('Deleted');
      load();
    } catch {
      toast.error('Delete failed');
    }
  };

  const handleResetViews = (p) => {
    setConfirm({ kind: 'reset', p });
    setConfirmOpen(true);
  };

  const doResetViews = async (p) => {
    try {
      await api.post(`/admin/promotions/${p.id}/reset-views`);
      toast.success('Views reset');
      load();
    } catch {
      toast.error('Reset failed');
    }
  };

  const runConfirm = async () => {
    if (!confirm || !confirmOpen || confirmPending) return;
    setConfirmPending(true);
    try {
      if (confirm.kind === 'delete') await doDelete(confirm.p);
      else await doResetViews(confirm.p);
    } finally {
      setConfirmPending(false);
      // Keep `confirm` so the dialog copy doesn't flip during its exit animation.
      setConfirmOpen(false);
    }
  };

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Engagement"
          title="Promotions"
          description="Posters shown to users on first activity each day"
          actions={
            <Button type="button" onClick={openCreate}>
              <Plus aria-hidden="true" />
              New
            </Button>
          }
        />
      </BlurFade>

      {loading ? (
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
          <span className="sr-only">Loading</span>
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-72 rounded-xl" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="surface">
          <EmptyState
            icon={Megaphone}
            title="No promotions yet"
            description="Create your first poster to greet users with an announcement on login."
          />
        </div>
      ) : (
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((p) => {
            const now = Date.now();
            const startsAt = p.starts_at ? new Date(p.starts_at).getTime() : 0;
            const endsAt = p.ends_at ? new Date(p.ends_at).getTime() : null;
            let phase = 'live';
            if (!p.is_active) phase = 'paused';
            else if (startsAt > now) phase = 'scheduled';
            else if (endsAt && endsAt < now) phase = 'expired';

            const badge = PHASE_BADGE[phase];

            return (
              <article key={p.id} className="surface flex min-w-0 flex-col overflow-hidden">
                <div className="relative aspect-[16/9] w-full overflow-hidden border-b border-border bg-inset">
                  <img src={p.image_url} alt={p.title} className="h-full w-full object-cover" />
                  <div className="absolute top-3 left-3">
                    <StatusBadge status={phase} label={phase} variant={badge.variant} icon={badge.icon} className="bg-overlay/90 backdrop-blur-sm" />
                  </div>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-2 p-4">
                  <h3 className="truncate text-base font-semibold tracking-tight text-foreground" title={p.title}>{p.title}</h3>
                  {p.description && (
                    <p className="line-clamp-2 text-sm break-words text-muted-foreground">{p.description}</p>
                  )}
                  <dl className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2 text-xs text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <Flag className="size-3.5" aria-hidden="true" />
                      <dt className="sr-only">Priority</dt>
                      <dd className="num">P{p.priority}</dd>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Eye className="size-3.5" aria-hidden="true" />
                      <dt className="sr-only">Views</dt>
                      <dd className="num">{p._count?.views ?? 0}</dd>
                    </div>
                    {p.ends_at && (
                      <div className="flex min-w-0 items-center gap-1.5">
                        <CalendarX2 className="size-3.5 shrink-0" aria-hidden="true" />
                        <dt className="sr-only">Ends</dt>
                        <dd className="num truncate">{fmtDate(p.ends_at)}</dd>
                      </div>
                    )}
                  </dl>
                </div>

                <div className="grid grid-cols-4 border-t border-border">
                  <button
                    type="button"
                    onClick={() => openEdit(p)}
                    aria-label="Edit"
                    className="flex h-11 items-center justify-center gap-1.5 border-r border-border text-xs font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Pencil className="size-4" aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleActive(p)}
                    aria-label={p.is_active ? 'Pause' : 'Activate'}
                    className="flex h-11 items-center justify-center gap-1.5 border-r border-border text-xs font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    {p.is_active ? <Pause className="size-4" aria-hidden="true" /> : <Play className="size-4" aria-hidden="true" />}
                    <span>{p.is_active ? 'Pause' : 'Activate'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleResetViews(p)}
                    aria-label="Reset views"
                    className="flex h-11 items-center justify-center gap-1.5 border-r border-border text-xs font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <RotateCcw className="size-4" aria-hidden="true" />
                    <span>Reset</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(p)}
                    aria-label="Delete"
                    className="flex h-11 items-center justify-center gap-1.5 text-xs font-semibold text-danger transition-colors hover:bg-danger-soft"
                  >
                    <Trash2 className="size-4" aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Dialog open={showForm} onOpenChange={(v) => { if (!v && saving) return; setShowForm(v); }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{form.id ? 'Edit Promotion' : 'New Promotion'}</DialogTitle>
            <DialogDescription>Posters shown to users on first activity each day</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="grid gap-6 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
            {/* Poster */}
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-sm font-medium text-foreground">
                Poster Image<span className="ml-0.5 text-danger" aria-hidden="true">*</span>
              </span>
              {imagePreview ? (
                <div className="w-full overflow-hidden rounded-xl border border-border bg-inset">
                  <img src={imagePreview} alt="preview" className="max-h-64 w-full object-contain" />
                </div>
              ) : (
                <div className="flex aspect-[16/9] w-full items-center justify-center rounded-xl border border-border bg-inset text-subtle-foreground md:aspect-[4/3]">
                  <ImageIcon className="size-8" aria-hidden="true" />
                </div>
              )}
              <label
                htmlFor="promo-image"
                className="flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong bg-inset px-3 py-2.5 text-center text-sm font-medium text-foreground transition-colors hover:bg-elevated focus-within:border-ring"
              >
                <Upload className="size-4 shrink-0" aria-hidden="true" />
                {imagePreview ? 'Replace image' : 'Choose image (JPG/PNG/WebP)'}
                <input id="promo-image" type="file" accept="image/jpeg,image/png,image/webp" onChange={handleImage} className="sr-only" />
              </label>
            </div>

            <div className="flex min-w-0 flex-col gap-4">
              <Field label="Title" htmlFor="promo-title" required>
                <Input
                  id="promo-title"
                  type="text"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  required
                  maxLength={120}
                  placeholder="Diwali Bonus: 10% extra ROI"
                />
              </Field>

              <Field label="Description" htmlFor="promo-description">
                <Textarea
                  id="promo-description"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  maxLength={500}
                  rows={3}
                  className="min-h-20 resize-none"
                  placeholder="Invest before Diwali to earn 10% bonus ROI for 30 days."
                />
              </Field>

              <div className="grid grid-cols-2 gap-4">
                <Field label="CTA Text" htmlFor="promo-cta">
                  <Input
                    id="promo-cta"
                    type="text"
                    value={form.cta_text}
                    onChange={(e) => setForm({ ...form, cta_text: e.target.value })}
                    maxLength={32}
                    placeholder="Invest Now"
                  />
                </Field>
                <Field label="Priority" htmlFor="promo-priority">
                  <Input
                    id="promo-priority"
                    type="number"
                    value={form.priority}
                    onChange={(e) => setForm({ ...form, priority: Number(e.target.value) || 0 })}
                    className="num font-mono"
                  />
                </Field>
              </div>

              <Field label="CTA Link URL" htmlFor="promo-link">
                <Input
                  id="promo-link"
                  type="text"
                  value={form.link_url}
                  onChange={(e) => setForm({ ...form, link_url: e.target.value })}
                  className="font-mono"
                  placeholder="/investments or https://..."
                />
              </Field>

              {/* Side by side only while the form is one column (sm); in the
                  md two-column dialog the datetime values were clipped. */}
              <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-1">
                <Field label="Starts" htmlFor="promo-starts">
                  <Input
                    id="promo-starts"
                    type="datetime-local"
                    value={form.starts_at}
                    onChange={(e) => setForm({ ...form, starts_at: e.target.value })}
                    className="num"
                  />
                </Field>
                <Field label="Ends" htmlFor="promo-ends">
                  <Input
                    id="promo-ends"
                    type="datetime-local"
                    value={form.ends_at}
                    onChange={(e) => setForm({ ...form, ends_at: e.target.value })}
                    className="num"
                  />
                </Field>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-inset px-4 py-3">
                <label htmlFor="promo-active" className="min-w-0 cursor-pointer">
                  <span className="block text-sm font-semibold text-foreground">Active</span>
                  <span className="block text-xs text-muted-foreground">When off, no users will see this promo</span>
                </label>
                <Switch
                  id="promo-active"
                  checked={form.is_active}
                  onCheckedChange={(checked) => setForm({ ...form, is_active: checked })}
                />
              </div>
            </div>

            <div className="flex flex-col-reverse gap-2 border-t border-border pt-4 sm:flex-row sm:justify-end md:col-span-2">
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => setShowForm(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving} aria-busy={saving} className={cn('sm:min-w-32')}>
                {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {saving ? 'Saving...' : (form.id ? 'Update' : 'Create')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(v) => { if (!v) setConfirmOpen(false); }}
        title={confirm?.kind === 'delete' ? 'Delete promotion?' : 'Reset views?'}
        description={
          confirm?.kind === 'delete'
            ? `Delete "${confirm?.p?.title}"? This cannot be undone.`
            : `Reset views for "${confirm?.p?.title}"? Every user will see it again today.`
        }
        confirmLabel={confirm?.kind === 'delete' ? 'Delete' : 'Reset views'}
        tone={confirm?.kind === 'delete' ? 'danger' : 'default'}
        pending={confirmPending}
        onConfirm={runConfirm}
      />
    </Page>
  );
}
