import { useState, useEffect, useCallback, memo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft, ArrowLeftRight, CalendarDays, Camera, Check, Copy, Crown, KeyRound, Link2, Loader2,
  Lock, Pencil, Phone, QrCode, ShieldCheck, Trash2, UserRound, X,
} from 'lucide-react';
import api, { getImageUrl } from '../lib/api';
import toast from 'react-hot-toast';
import { useAuth } from '../features/auth/AuthProvider';
import useActivationStatus from '../features/activation/useActivationStatus';
import IdStatusBadge from '../features/activation/components/IdStatusBadge';
import { cn } from '@/lib/utils';
import { Page, Section, Field, StatusBadge, EmptyState, PageLoader, IconTile } from '@/components/system';
import { copyText, COPY_FAILED } from '@/lib/clipboard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

/** Read-mode label/value row. */
function InfoRow({ label, children, className }) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1 border-b border-border py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6', className)}>
      <dt className="shrink-0 text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm font-medium break-words text-foreground sm:text-right">{children}</dd>
    </div>
  );
}

function Profile() {
  const navigate = useNavigate();
  const { user } = useAuth();
  // Shared react-query cache with the dashboard card — no extra request.
  const { status: activation } = useActivationStatus();
  const [profile, setProfile] = useState(null);
  // Sessions cached before login returned is_core_member lack the flag on
  // `user`; fall back to the freshly loaded profile.
  const isCore = user?.is_core_member || profile?.is_core_member;
  const [editData, setEditData] = useState(null);
  const [sponsor, setSponsor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [profilePicture, setProfilePicture] = useState(null);
  const [uploadingPic, setUploadingPic] = useState(false);
  const [upiId, setUpiId] = useState('');
  const [upiQrUrl, setUpiQrUrl] = useState('');
  const [upiQrPreview, setUpiQrPreview] = useState(null);
  const [savingUpi, setSavingUpi] = useState(false);
  const [uploadingQr, setUploadingQr] = useState(false);
  const [isEditingUpi, setIsEditingUpi] = useState(false);
  const [showPwModal, setShowPwModal] = useState(false);
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwSaving, setPwSaving] = useState(false);

  const openPwModal = useCallback(() => {
    setPwCurrent('');
    setPwNew('');
    setPwConfirm('');
    setShowPwModal(true);
  }, []);

  const handleChangePassword = useCallback(async (e) => {
    e.preventDefault();
    if (pwNew.length < 6) {
      toast.error('New password must be at least 6 characters');
      return;
    }
    if (pwNew !== pwConfirm) {
      toast.error('Passwords do not match');
      return;
    }
    try {
      setPwSaving(true);
      await api.post('/auth/change-password', { current_password: pwCurrent, new_password: pwNew });
      toast.success('Password changed successfully');
      setShowPwModal(false);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to change password');
    } finally {
      setPwSaving(false);
    }
  }, [pwCurrent, pwNew, pwConfirm]);

  useEffect(() => {
    loadProfile();
  }, []);

  const loadProfile = async () => {
    try {
      const [profileRes, upiRes] = await Promise.allSettled([
        api.get('/auth/profile'),
        api.get('/wallet/upi'),
      ]);
      if (profileRes.status === 'fulfilled') {
        setProfile(profileRes.value.data);
        setEditData(profileRes.value.data);
        if (profileRes.value.data.sponsor) {
          setSponsor(profileRes.value.data.sponsor);
        }
      } else {
        toast.error('Failed to load profile');
        navigate('/dashboard');
        return;
      }
      if (upiRes.status === 'fulfilled') {
        setUpiId(upiRes.value.data.upi_id || '');
        setUpiQrUrl(upiRes.value.data.upi_qr_url || '');
      }
    } catch (err) {
      toast.error('Failed to load profile');
      navigate('/dashboard');
    } finally {
      setLoading(false);
    }
  };

  const handleEditToggle = useCallback(() => {
    if (isEditMode) {
      // Cancel edit - reset edit data to original
      setEditData(profile);
    }
    setIsEditMode(!isEditMode);
  }, [isEditMode, profile]);

  const handleInputChange = useCallback((field, value) => {
    setEditData(prev => ({
      ...prev,
      [field]: value
    }));
  }, []);

  const handleSaveProfile = useCallback(async () => {
    try {
      setSaving(true);
      const updates = {};

      // Only include fields that changed
      if (editData.full_name !== profile.full_name) updates.full_name = editData.full_name;
      if (editData.email !== profile.email) updates.email = editData.email;
      if (editData.phone !== profile.phone) updates.phone = editData.phone;

      if (Object.keys(updates).length === 0) {
        toast.success('No changes made');
        setIsEditMode(false);
        return;
      }

      const res = await api.put('/auth/profile', updates);
      setProfile(res.data);
      setEditData(res.data);
      setIsEditMode(false);
      toast.success('Profile updated successfully!');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update profile');
    } finally {
      setSaving(false);
    }
  }, [editData, profile]);

  const copyToClipboard = useCallback(async (text) => {
    if (!(await copyText(text))) {
      toast.error(COPY_FAILED);
      return;
    }
    setCopied(true);
    toast.success('Copied to clipboard!');
    setTimeout(() => setCopied(false), 2000);
  }, []);

  const handleProfilePictureUpload = useCallback(async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Validate file size (max 5MB)
    if (file.size > 5 * 1024 * 1024) {
      toast.error('File size must be less than 5MB');
      return;
    }

    // Validate file type
    if (!file.type.startsWith('image/')) {
      toast.error('Please upload an image file');
      return;
    }

    try {
      setUploadingPic(true);
      const formData = new FormData();
      formData.append('profile_picture', file);

      const res = await api.post('/auth/profile-picture', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      // Show preview
      const reader = new FileReader();
      reader.onload = (e) => {
        setProfilePicture(e.target?.result);
      };
      reader.readAsDataURL(file);

      setProfile(res.data);
      setEditData(res.data);
      toast.success('Profile picture updated!');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to upload picture');
    } finally {
      setUploadingPic(false);
    }
  }, []);

  const handleSaveUpiId = useCallback(async () => {
    if (!upiId.trim()) {
      toast.error('Please enter a UPI ID');
      return;
    }
    try {
      setSavingUpi(true);
      await api.put('/wallet/upi', { upi_id: upiId.trim() });
      toast.success('UPI ID saved!');
      setIsEditingUpi(false);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save UPI ID');
    } finally {
      setSavingUpi(false);
    }
  }, [upiId]);

  const handleUpiQrUpload = useCallback(async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      toast.error('File size must be less than 5MB');
      return;
    }

    if (!file.type.startsWith('image/')) {
      toast.error('Please upload an image file');
      return;
    }

    try {
      setUploadingQr(true);
      const formData = new FormData();
      formData.append('upi_qr', file);
      if (upiId.trim()) {
        formData.append('upi_id', upiId.trim());
      }

      const res = await api.post('/wallet/upi-qr', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      // Show preview
      const reader = new FileReader();
      reader.onload = (e) => setUpiQrPreview(e.target?.result);
      reader.readAsDataURL(file);

      setUpiQrUrl(res.data.upi_qr_url);
      if (res.data.upi_id) setUpiId(res.data.upi_id);
      toast.success('UPI QR uploaded!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to upload QR code');
    } finally {
      setUploadingQr(false);
    }
  }, [upiId]);

  const handleRemoveQr = useCallback(async () => {
    try {
      setUploadingQr(true);
      await api.delete('/wallet/upi-qr');
      setUpiQrUrl('');
      setUpiQrPreview(null);
      toast.success('QR code removed');
    } catch (err) {
      toast.error('Failed to remove QR code');
    } finally {
      setUploadingQr(false);
    }
  }, []);

  const formatDate = (dateString) => {
    if (!dateString) return 'N/A';
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  };

  const getInitials = (fullName) => {
    if (!fullName) return 'U';
    const names = fullName.trim().split(' ');
    if (names.length === 1) return names[0][0].toUpperCase();
    return (names[0][0] + names[names.length - 1][0]).toUpperCase();
  };

  if (loading) {
    return <PageLoader />;
  }

  if (!profile) {
    return (
      <Page>
        <EmptyState icon={UserRound} title="Profile not found" />
      </Page>
    );
  }

  const avatarSrc = profilePicture || profile?.profile_picture_url;
  const referralLink = `thefuturegrowth.in/register?ref=${profile?.referral_code}`;

  // Original value shown under an edited field, exactly as before.
  const originalHint = (value) => (
    <span className="flex flex-wrap items-center gap-1.5">
      <span>Original:</span>
      <span className="font-semibold break-all text-warning">{value}</span>
    </span>
  );

  return (
    <Page>
      <div className="mb-5 flex items-center justify-between gap-3 sm:mb-6">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="icon" onClick={() => navigate(-1)} aria-label="Go back" className="-ml-2 shrink-0">
            <ArrowLeft className="size-5" aria-hidden="true" />
          </Button>
          <h1 className="truncate font-display text-[1.5rem] leading-[1.15] font-medium tracking-[-0.02em] text-foreground sm:text-[1.75rem]">
            My Profile
          </h1>
        </div>
        {isEditMode && (
          <Badge variant="info" className="shrink-0 uppercase">
            <Pencil aria-hidden="true" /> Editing
          </Badge>
        )}
      </div>

      <BlurFade>
        <section className="surface-hero relative mb-6 overflow-hidden p-5 sm:p-6 lg:mb-8">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <div className="relative w-fit shrink-0">
              <div className="flex size-20 items-center justify-center overflow-hidden rounded-2xl border border-border-strong bg-primary-soft sm:size-24">
                {avatarSrc ? (
                  <img src={avatarSrc} alt="Profile" className="size-full object-cover" />
                ) : (
                  <span className="font-display text-3xl font-medium text-primary">{getInitials(editData?.full_name)}</span>
                )}
                {uploadingPic && (
                  <span className="absolute inset-0 flex items-center justify-center rounded-2xl bg-background/70">
                    <Loader2 className="size-5 animate-spin text-primary" aria-hidden="true" />
                  </span>
                )}
              </div>
              <label
                className={cn(
                  'absolute -right-2 -bottom-2 flex size-10 cursor-pointer items-center justify-center rounded-full border border-border-strong bg-elevated text-foreground shadow-sm transition-colors hover:bg-overlay focus-within:ring-[3px] focus-within:ring-ring/50',
                  uploadingPic && 'cursor-not-allowed opacity-60',
                )}
                title={uploadingPic ? 'Uploading...' : 'Upload'}
              >
                <input
                  type="file"
                  accept="image/*"
                  onChange={handleProfilePictureUpload}
                  disabled={uploadingPic}
                  className="sr-only"
                  aria-label={uploadingPic ? 'Uploading...' : 'Upload profile picture'}
                />
                <Camera className="size-4" aria-hidden="true" />
              </label>
            </div>

            <div className="min-w-0 flex-1">
              {isCore ? (
                <Badge variant="core" className="mb-2 uppercase">
                  <Crown aria-hidden="true" /> Core Member
                </Badge>
              ) : (
                <p className="eyebrow mb-2">User Account</p>
              )}
              <h2 className="font-display text-2xl leading-tight font-medium tracking-tight break-words text-foreground sm:text-[1.5rem]">
                {editData?.full_name || 'User'}
              </h2>
              <p className="mt-1 text-sm break-all text-muted-foreground">{editData?.email}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <IdStatusBadge status={activation} />
                {isCore && profile?.core_member_since && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <CalendarDays className="size-3.5" aria-hidden="true" />
                    Member since {new Date(profile.core_member_since).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                  </span>
                )}
              </div>
            </div>
          </div>
        </section>
      </BlurFade>

      <div className="grid gap-6 lg:grid-cols-12 lg:gap-6">
        <div className="flex min-w-0 flex-col gap-5 lg:col-span-7 lg:gap-6">
          <Section
            title="Personal Information"
            description={isEditMode ? 'Update your name, email or phone number.' : undefined}
            actions={
              isEditMode ? null : (
                <Button variant="secondary" size="sm" onClick={handleEditToggle}>
                  <Pencil aria-hidden="true" /> Edit Profile
                </Button>
              )
            }
          >
            {isEditMode ? (
              <div className="space-y-5">
                <Field
                  label="Full Name"
                  htmlFor="profile-full-name"
                  hint={profile.full_name !== editData?.full_name ? originalHint(profile.full_name) : undefined}
                >
                  <Input
                    id="profile-full-name"
                    type="text"
                    value={editData?.full_name || ''}
                    onChange={(e) => handleInputChange('full_name', e.target.value)}
                    placeholder="Enter your full name"
                    autoComplete="name"
                  />
                </Field>
                <Field
                  label="Email Address"
                  htmlFor="profile-email"
                  hint={profile.email !== editData?.email ? originalHint(profile.email) : undefined}
                >
                  <Input
                    id="profile-email"
                    type="email"
                    value={editData?.email || ''}
                    onChange={(e) => handleInputChange('email', e.target.value)}
                    placeholder="Enter your email"
                    autoComplete="email"
                  />
                </Field>
                <Field
                  label="Phone Number"
                  htmlFor="profile-phone"
                  hint={profile.phone !== editData?.phone ? originalHint(profile.phone) : undefined}
                >
                  <Input
                    id="profile-phone"
                    type="tel"
                    value={editData?.phone || ''}
                    onChange={(e) => handleInputChange('phone', e.target.value)}
                    placeholder="Enter your phone number"
                    autoComplete="tel"
                  />
                </Field>

                <dl className="rounded-xl border border-border bg-inset px-4">
                  <InfoRow label="Member Since">
                    <span className="num inline-flex items-center gap-1.5">
                      <CalendarDays className="size-4 text-brand-sun" aria-hidden="true" />
                      {formatDate(profile?.created_at)}
                    </span>
                  </InfoRow>
                  <InfoRow label="Account Status">
                    <StatusBadge status="active" label="Active" />
                  </InfoRow>
                </dl>

                <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
                  <Button variant="outline" onClick={handleEditToggle} disabled={saving} className="h-11 sm:h-10">
                    <X aria-hidden="true" /> Cancel
                  </Button>
                  <Button onClick={handleSaveProfile} disabled={saving} className="h-11 sm:h-10">
                    {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
                    {saving ? 'Saving...' : 'Save Changes'}
                  </Button>
                </div>
              </div>
            ) : (
              <dl>
                <InfoRow label="Full Name">{profile?.full_name}</InfoRow>
                <InfoRow label="Email Address"><span className="break-all">{profile?.email}</span></InfoRow>
                <InfoRow label="Phone Number"><span className="num">{profile?.phone}</span></InfoRow>
                <InfoRow label="Member Since">
                  <span className="num inline-flex items-center gap-1.5">
                    <CalendarDays className="size-4 text-brand-sun" aria-hidden="true" />
                    {formatDate(profile?.created_at)}
                  </span>
                </InfoRow>
                <InfoRow label="Account Status">
                  <StatusBadge status="active" label="Active" />
                </InfoRow>
              </dl>
            )}
          </Section>

          <Section title="Security" description="Your sign-in password.">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <IconTile icon={ShieldCheck} tone="primary" />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">Password</p>
                  <p className="text-xs text-muted-foreground">
                    {isEditMode ? 'Save or cancel your profile edits to change it.' : 'Change the password you use to sign in.'}
                  </p>
                </div>
              </div>
              {!isEditMode && (
                <Button variant="outline" onClick={openPwModal} className="h-11 w-full sm:h-10 sm:w-auto">
                  <Lock aria-hidden="true" /> Change Password
                </Button>
              )}
            </div>
          </Section>
        </div>

        <div className="flex min-w-0 flex-col gap-5 lg:col-span-5 lg:gap-6">
          <Section title="Referral Details">
            <div className="space-y-6">
              <div>
                <p className="mb-2 text-sm font-medium text-foreground">Your Referral Code</p>
                <button
                  type="button"
                  onClick={() => copyToClipboard(profile?.referral_code)}
                  aria-label={`Copy referral code ${profile?.referral_code || ''}`}
                  className="group flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary-soft px-4 py-3 text-left transition-colors hover:border-primary/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  <span className="min-w-0 truncate font-mono text-lg font-semibold tracking-wider text-foreground">
                    {profile?.referral_code}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-xs font-semibold text-primary">
                    {copied ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
                    {copied ? 'Copied' : 'Copy'}
                  </span>
                </button>
                <p className="mt-2 text-xs text-muted-foreground">Share this code with friends to earn referral commissions</p>
              </div>

              <div>
                <p className="mb-2 text-sm font-medium text-foreground">Your Referral Link</p>
                <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-inset py-1.5 pr-1.5 pl-3">
                  <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <p className="min-w-0 flex-1 font-mono text-xs break-all text-brand-blue">{referralLink}</p>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => copyToClipboard(`https://${referralLink}`)}
                    aria-label="Copy referral link"
                    className="shrink-0"
                  >
                    <Copy aria-hidden="true" />
                  </Button>
                </div>
              </div>

              <div className="border-t border-border pt-5">
                {sponsor ? (
                  <>
                    <p className="mb-2 text-sm font-medium text-foreground">Your Sponsor</p>
                    <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-elevated/50 p-3.5">
                      <IconTile icon={UserRound} tone="info" />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold break-words text-foreground">{sponsor.full_name}</p>
                        {sponsor.email && <p className="text-xs break-all text-muted-foreground">{sponsor.email}</p>}
                        {sponsor.phone && (
                          <p className="num mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                            <Phone className="size-3.5 shrink-0" aria-hidden="true" />
                            {sponsor.phone}
                          </p>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="mb-2 text-sm font-medium text-foreground">Sponsor</p>
                    <div className="rounded-xl border border-dashed border-border-strong px-4 py-3 text-center">
                      <p className="text-sm text-muted-foreground">No sponsor assigned (Direct signup)</p>
                    </div>
                  </>
                )}
              </div>
            </div>
          </Section>

          <Section title="UPI Payment Details">
            <div className="space-y-6">
              <div>
                {isEditingUpi ? (
                  <div className="space-y-4">
                    <Field label="UPI ID" htmlFor="profile-upi-id" hint="This UPI ID will be used for receiving withdrawal payments">
                      <Input
                        id="profile-upi-id"
                        type="text"
                        value={upiId}
                        onChange={(e) => setUpiId(e.target.value)}
                        placeholder="yourname@upi"
                        className="font-mono"
                        autoComplete="off"
                      />
                    </Field>
                    <div className="flex gap-2">
                      <Button onClick={handleSaveUpiId} disabled={savingUpi} className="h-11 flex-1 sm:h-10">
                        {savingUpi ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
                        {savingUpi ? 'Saving...' : 'Save'}
                      </Button>
                      <Button variant="outline" onClick={() => setIsEditingUpi(false)} disabled={savingUpi} className="h-11 sm:h-10">
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="mb-2 text-sm font-medium text-foreground">UPI ID</p>
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="num min-w-0 flex-1 rounded-xl border border-border bg-inset px-4 py-3 font-mono text-sm break-all text-foreground">
                        {upiId || <span className="font-sans text-subtle-foreground">Not set</span>}
                      </div>
                      <Button
                        variant="secondary"
                        size="icon-lg"
                        onClick={() => setIsEditingUpi(true)}
                        aria-label="Edit UPI ID"
                        className="shrink-0"
                      >
                        <Pencil aria-hidden="true" />
                      </Button>
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">This UPI ID will be used for receiving withdrawal payments</p>
                  </>
                )}
              </div>

              <div className="border-t border-border pt-5">
                <p className="mb-3 text-sm font-medium text-foreground">UPI QR Code</p>
                {(upiQrPreview || upiQrUrl) ? (
                  <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center lg:flex-col xl:flex-row">
                    <div className="relative w-fit shrink-0 rounded-2xl bg-white p-3 ring-1 ring-border">
                      <img
                        src={upiQrPreview || getImageUrl(upiQrUrl)}
                        alt="UPI QR Code"
                        className="size-44 rounded-lg object-contain sm:size-40"
                      />
                      {uploadingQr && (
                        <span className="absolute inset-0 flex items-center justify-center rounded-2xl bg-background/70">
                          <Loader2 className="size-5 animate-spin text-primary" aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <div className="flex w-full gap-2 sm:w-auto sm:flex-col lg:w-full lg:flex-row xl:w-auto xl:flex-col">
                      <label
                        className={cn(
                          'inline-flex h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border bg-elevated px-4 text-sm font-semibold text-foreground transition-colors hover:bg-overlay focus-within:ring-[3px] focus-within:ring-ring/50 sm:h-10',
                          uploadingQr && 'pointer-events-none opacity-50',
                        )}
                      >
                        <ArrowLeftRight className="size-4" aria-hidden="true" />
                        Replace
                        <input
                          type="file"
                          accept="image/*"
                          onChange={handleUpiQrUpload}
                          disabled={uploadingQr}
                          className="sr-only"
                        />
                      </label>
                      <Button
                        variant="destructive"
                        onClick={handleRemoveQr}
                        disabled={uploadingQr}
                        className="h-11 flex-1 sm:h-10"
                      >
                        <Trash2 aria-hidden="true" /> Remove
                      </Button>
                    </div>
                  </div>
                ) : (
                  <label
                    className={cn(
                      'group block cursor-pointer rounded-xl border-2 border-dashed border-border-strong p-7 text-center transition-colors hover:border-primary/40 hover:bg-primary-soft/40 focus-within:ring-[3px] focus-within:ring-ring/50',
                      uploadingQr && 'pointer-events-none opacity-70',
                    )}
                  >
                    <span className="mx-auto mb-3 flex size-12 items-center justify-center rounded-xl bg-primary-soft text-primary">
                      {uploadingQr ? <Loader2 className="size-5 animate-spin" aria-hidden="true" /> : <QrCode className="size-5" aria-hidden="true" />}
                    </span>
                    <span className="block text-sm font-semibold text-foreground">
                      {uploadingQr ? 'Uploading...' : 'Upload UPI QR Code'}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">PNG, JPG or WebP • Max 5MB</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleUpiQrUpload}
                      disabled={uploadingQr}
                      className="sr-only"
                    />
                  </label>
                )}
              </div>
            </div>
          </Section>
        </div>
      </div>

      <Dialog
        open={showPwModal}
        onOpenChange={(open) => { if (!open && !pwSaving) setShowPwModal(false); }}
      >
        <DialogContent
          showCloseButton={!pwSaving}
          onEscapeKeyDown={(e) => { if (pwSaving) e.preventDefault(); }}
          onInteractOutside={(e) => { if (pwSaving) e.preventDefault(); }}
        >
          <DialogHeader>
            <span className="mb-1 flex size-10 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <KeyRound className="size-5" aria-hidden="true" />
            </span>
            <DialogTitle>Change Password</DialogTitle>
            <DialogDescription>Enter your current password, then choose a new one.</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleChangePassword} className="space-y-5">
            <Field label="Current Password" htmlFor="pw-current">
              <Input id="pw-current" type="password" value={pwCurrent} onChange={(e) => setPwCurrent(e.target.value)} required autoFocus autoComplete="current-password" />
            </Field>
            <Field label="New Password" htmlFor="pw-new">
              <Input id="pw-new" type="password" value={pwNew} onChange={(e) => setPwNew(e.target.value)} required minLength={6} autoComplete="new-password" />
            </Field>
            <Field label="Confirm New Password" htmlFor="pw-confirm">
              <Input id="pw-confirm" type="password" value={pwConfirm} onChange={(e) => setPwConfirm(e.target.value)} required minLength={6} autoComplete="new-password" />
            </Field>
            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" disabled={pwSaving} onClick={() => setShowPwModal(false)} className="h-11 sm:h-10">
                Cancel
              </Button>
              <Button type="submit" disabled={pwSaving} className="h-11 sm:h-10">
                {pwSaving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {pwSaving ? 'Saving...' : 'Update'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Page>
  );
}

export default memo(Profile);
