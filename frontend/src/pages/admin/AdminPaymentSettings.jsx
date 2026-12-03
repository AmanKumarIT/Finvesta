import { useState, useEffect } from 'react';
import { CheckCircle2, Landmark, Loader2, QrCode, Save, Smartphone, Upload } from 'lucide-react';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import { Page, PageHeader, Section, Field, PageLoader, IconTile } from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export default function AdminPaymentSettings() {
  const [settings, setSettings] = useState({
    upi_id: '',
    qr_image_url: '',
    account_holder: '',
    bank_name: '',
    bank_branch: '',
    ifsc_code: '',
    account_number: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [qrFile, setQrFile] = useState(null);
  const [qrPreview, setQrPreview] = useState('');

  useEffect(() => { loadSettings(); }, []);

  const loadSettings = async () => {
    try {
      const { data } = await api.get('/admin/payment-settings');
      setSettings(data);
      setQrPreview(data.qr_image_url || '');
    } catch {
      toast.error('Failed to load settings');
    } finally {
      setLoading(false);
    }
  };

  const handleQrChange = (e) => {
    const file = e.target.files[0];
    if (file) {
      setQrFile(file);
      setQrPreview(URL.createObjectURL(file));
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const formData = new FormData();
      formData.append('upi_id', settings.upi_id);
      formData.append('account_holder', settings.account_holder);
      formData.append('bank_name', settings.bank_name);
      formData.append('bank_branch', settings.bank_branch);
      formData.append('ifsc_code', settings.ifsc_code);
      formData.append('account_number', settings.account_number);
      if (qrFile) {
        formData.append('qr_image', qrFile);
      }
      const { data } = await api.post('/admin/payment-settings', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setSettings(data);
      setQrFile(null);
      setQrPreview(data.qr_image_url || '');
      toast.success('Settings saved!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const updateField = (field, value) => {
    setSettings(prev => ({ ...prev, [field]: value }));
  };

  if (loading) {
    return <PageLoader />;
  }

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Configuration"
          title="Payment Settings"
          description="Configure UPI, QR code, and bank details shown to users"
        />
      </BlurFade>

      <form onSubmit={handleSave} className="space-y-6">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] xl:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
          {/* QR Code Upload */}
          <Section
            title={<span className="flex items-center gap-2.5"><IconTile icon={QrCode} tone="primary" className="size-8 rounded-lg" />QR Code</span>}
            className="lg:row-span-2"
          >
            <div className="flex flex-col gap-4 sm:flex-row lg:flex-col">
              {/* Preview */}
              <div className="mx-auto flex aspect-square w-full max-w-[14rem] shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-inset sm:mx-0 sm:w-40 lg:mx-auto lg:w-full lg:max-w-[16rem]">
                {qrPreview ? (
                  <img src={qrPreview} alt="QR" className="h-full w-full object-contain" />
                ) : (
                  <span className="flex h-full w-full items-center justify-center text-subtle-foreground">
                    <QrCode className="size-12" aria-hidden="true" />
                  </span>
                )}
              </div>

              <label
                htmlFor="qr-upload"
                className="flex min-h-24 w-full flex-1 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-border bg-inset px-3 py-4 text-center transition-colors hover:border-primary/40 hover:bg-elevated focus-within:border-ring"
              >
                {qrFile ? (
                  <span className="flex min-w-0 max-w-full items-center gap-2">
                    <CheckCircle2 className="size-5 shrink-0 text-success" aria-hidden="true" />
                    <span className="truncate text-sm font-semibold text-foreground">{qrFile.name}</span>
                  </span>
                ) : (
                  <>
                    <Upload className="size-5 text-muted-foreground" aria-hidden="true" />
                    <span className="text-sm font-medium text-foreground">Upload new QR image</span>
                    <span className="text-xs text-subtle-foreground">JPG, PNG or WebP</span>
                  </>
                )}
                <input id="qr-upload" type="file" accept="image/jpeg,image/png,image/webp" onChange={handleQrChange} className="sr-only" />
              </label>
            </div>
          </Section>

          <Section
            title={<span className="flex items-center gap-2.5"><IconTile icon={Smartphone} tone="warning" className="size-8 rounded-lg" />UPI Details</span>}
          >
            <Field label="UPI ID" htmlFor="upi_id">
              <Input
                id="upi_id"
                type="text"
                value={settings.upi_id}
                onChange={(e) => updateField('upi_id', e.target.value)}
                placeholder="example@upi"
                className="font-mono"
              />
            </Field>
          </Section>

          <Section
            title={<span className="flex items-center gap-2.5"><IconTile icon={Landmark} tone="success" className="size-8 rounded-lg" />Bank Details</span>}
          >
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="Account Holder" htmlFor="account_holder" className="sm:col-span-2">
                <Input
                  id="account_holder"
                  type="text"
                  value={settings.account_holder}
                  onChange={(e) => updateField('account_holder', e.target.value)}
                  placeholder="John Doe"
                />
              </Field>
              <Field label="Bank Name" htmlFor="bank_name">
                <Input
                  id="bank_name"
                  type="text"
                  value={settings.bank_name}
                  onChange={(e) => updateField('bank_name', e.target.value)}
                  placeholder="SBI"
                />
              </Field>
              <Field label="Branch" htmlFor="bank_branch">
                <Input
                  id="bank_branch"
                  type="text"
                  value={settings.bank_branch}
                  onChange={(e) => updateField('bank_branch', e.target.value)}
                  placeholder="Main Branch"
                />
              </Field>
              <Field label="IFSC Code" htmlFor="ifsc_code">
                <Input
                  id="ifsc_code"
                  type="text"
                  value={settings.ifsc_code}
                  onChange={(e) => updateField('ifsc_code', e.target.value)}
                  placeholder="SBIN0001234"
                  className="font-mono"
                />
              </Field>
              <Field label="Account Number" htmlFor="account_number">
                <Input
                  id="account_number"
                  type="text"
                  value={settings.account_number}
                  onChange={(e) => updateField('account_number', e.target.value)}
                  placeholder="1234567890"
                  className="font-mono"
                />
              </Field>
            </div>
          </Section>
        </div>

        {/* Save Button */}
        <div className="flex flex-col gap-3 border-t border-border pt-5 sm:flex-row sm:items-center sm:justify-end">
          <Button type="submit" size="lg" disabled={saving} aria-busy={saving} className="w-full sm:w-auto sm:min-w-48">
            {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
            <span>{saving ? 'Saving...' : 'Save Settings'}</span>
          </Button>
        </div>
      </form>
    </Page>
  );
}
