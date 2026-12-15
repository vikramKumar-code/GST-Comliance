import { lazy, Suspense, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Building2,
  ShieldCheck,
  CreditCard,
  Bot,
  Eye,
  EyeOff,
  CheckCircle2,
  Lock,
  Info,
  ArrowRight,
  Trash2,
  Globe
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { updateWorkspace } from '../api/auth.api';
import { isValidGstin } from '../utils/validators';
import { PageHeader, Card, CardHeader, CardTitle, CardDescription, CardContent, Button, Badge, Tabs, Input } from '../components/ui';
import ConfirmDialog from '../components/common/ConfirmDialog';
import ErrorMessage from '../components/ErrorMessage';

const PortalLoginCaptchaModal = lazy(() => import('../components/PortalLoginCaptchaModal'));

const ROLE_DEFINITIONS = [
  {
    id: 'OWNER',
    title: 'Workspace Owner',
    desc: 'Full administrative authority. Manages users, billing and subscriptions, company GSTIN configuration, and statutory filings.',
    variant: 'success',
    rights: ['Manage all users & roles', 'View subscription billing', 'Configure GSTIN & RPA', 'Full return filing authority'],
  },
  {
    id: 'ADMIN',
    title: 'Organization Admin',
    desc: 'Manages operational users, company profile, invoice registers, and ITC reconciliation workflows.',
    variant: 'indigo',
    rights: ['Sales & purchase management', 'ITC 2B reconciliation', 'Prepare & file GST returns', 'Export compliance reports'],
  },
  {
    id: 'MEMBER',
    title: 'Member / Operator',
    desc: 'Creates invoices, purchase bills, and credit notes, and assists with monthly return preparation.',
    variant: 'blue',
    rights: ['Create sales invoices', 'Record purchase bills', 'View GSTR-1, 2B, 3B', 'Download tax registers'],
  },
  {
    id: 'VIEWER',
    title: 'Viewer / Auditor',
    desc: 'Read-only inspection access across invoices, returns, and tax registers without modification privileges.',
    variant: 'neutral',
    rights: ['View dashboards & KPIs', 'Inspect GSTR-1, 2B, 3B', 'Read-only tax reports', 'No edit or filing actions'],
  },
];

export default function SettingsPage() {
  const { user, checkAuth } = useAuth();

  const [orgName, setOrgName] = useState(user?.workspaceName || user?.name || '');
  const [tradeNameInput, setTradeNameInput] = useState(user?.tradeName || '');
  const [gstinInput, setGstinInput] = useState(user?.gstin || '');
  const [addressInput, setAddressInput] = useState(user?.address || '');
  const [stateCodeInput, setStateCodeInput] = useState(user?.stateCode || '');

  // GST Portal RPA Credentials
  const [portalUsernameInput, setPortalUsernameInput] = useState(
    user?.gstPortalUsername || user?.gstin || ''
  );
  const [portalPasswordInput, setPortalPasswordInput] = useState('');
  const [showPortalPassword, setShowPortalPassword] = useState(false);
  const [savingPortal, setSavingPortal] = useState(false);
  const [portalSuccessMsg, setPortalSuccessMsg] = useState(null);
  const [portalErrorMsg, setPortalErrorMsg] = useState(null);
  const [showClearPasswordConfirm, setShowClearPasswordConfirm] = useState(false);
  const [showPortalCaptchaModal, setShowPortalCaptchaModal] = useState(false);

  const [saving, setSaving] = useState(false);
  const [successMsg, setSuccessMsg] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [settingsTab, setSettingsTab] = useState('profile');

  // Sync workspace fields cleanly whenever user switches active workspace
  const userSyncKey = user
    ? `${user.workspaceId || ''}|${user.gstin || ''}|${user.workspaceName || user.name || ''}|${user.tradeName || ''}|${user.address || ''}|${user.stateCode || ''}|${user.gstPortalUsername || ''}`
    : '';
  const [prevUserSyncKey, setPrevUserSyncKey] = useState(userSyncKey);
  if (user && userSyncKey !== prevUserSyncKey) {
    setPrevUserSyncKey(userSyncKey);
    setGstinInput(user.gstin || '');
    setOrgName(user.workspaceName || user.name || '');
    setTradeNameInput(user.tradeName || '');
    setAddressInput(user.address || '');
    setStateCodeInput(user.stateCode || '');
    setPortalUsernameInput(user.gstPortalUsername || user.gstin || '');
    setSuccessMsg(null);
    setErrorMsg(null);
    setPortalSuccessMsg(null);
    setPortalErrorMsg(null);
  }

  const handleSave = async (e) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const cleanGstin = gstinInput.trim().toUpperCase();
    if (cleanGstin && !isValidGstin(cleanGstin)) {
      setErrorMsg({
        code: 'INVALID_GSTIN',
        message: 'Please enter a valid 15-character GSTIN (for example, 33AANCS2882A1ZG).',
      });
      return;
    }

    setSaving(true);
    try {
      await updateWorkspace({
        name: orgName.trim() || undefined,
        tradeName: tradeNameInput.trim() || undefined,
        gstin: cleanGstin || undefined,
        address: addressInput.trim() || undefined,
        stateCode: stateCodeInput.trim().slice(0, 2) || undefined,
      });
      setSuccessMsg('Organization profile, registered address, and GSTIN saved.');
      await checkAuth().catch(() => {});
    } catch (err) {
      setErrorMsg(err);
    } finally {
      setSaving(false);
    }
  };

  const handleSavePortalCredentials = async (e) => {
    e.preventDefault();
    setPortalErrorMsg(null);
    setPortalSuccessMsg(null);

    const cleanUsername = portalUsernameInput.trim();
    if (!cleanUsername) {
      setPortalErrorMsg({
        code: 'VALIDATION_ERROR',
        message: 'Please enter your GST Portal username or GSTIN.',
      });
      return;
    }

    setSavingPortal(true);
    try {
      await updateWorkspace({
        gstPortalUsername: cleanUsername,
        gstPortalPassword: portalPasswordInput ? portalPasswordInput : undefined,
      });
      setPortalSuccessMsg('GST Portal credentials encrypted and saved securely.');
      setPortalPasswordInput('');
      await checkAuth().catch(() => {});
    } catch (err) {
      setPortalErrorMsg(err);
    } finally {
      setSavingPortal(false);
    }
  };

  const confirmClearPortalPassword = async () => {
    setShowClearPasswordConfirm(false);
    setPortalErrorMsg(null);
    setPortalSuccessMsg(null);
    setSavingPortal(true);
    try {
      await updateWorkspace({ gstPortalPassword: '' });
      setPortalSuccessMsg('Saved GST Portal password has been removed.');
      setPortalPasswordInput('');
      await checkAuth().catch(() => {});
    } catch (err) {
      setPortalErrorMsg(err);
    } finally {
      setSavingPortal(false);
    }
  };

  const isLinked = Boolean(user?.gstin);
  const activeRole = user?.workspaceRole || 'OWNER';
  const activePlan = user?.subscription?.plan || 'FREE';
  const activeStatus = user?.subscription?.status || 'ACTIVE';

  const tabItems = [
    {
      id: 'profile',
      label: 'Business Profile & GSTIN',
      icon: <Building2 className="w-3.5 h-3.5" />,
    },
    {
      id: 'roles',
      label: 'Role & Access Control',
      icon: <ShieldCheck className="w-3.5 h-3.5" />,
    },
    {
      id: 'subscriptions',
      label: 'Plan & Quotas',
      icon: <CreditCard className="w-3.5 h-3.5" />,
    },
    {
      id: 'portal_rpa',
      label: 'GST Portal Automation',
      icon: <Bot className="w-3.5 h-3.5" />,
      badge: user?.hasPortalPassword ? 'Active' : undefined,
    },
  ];

  return (
    <div className="space-y-4 sm:space-y-5 max-w-4xl">
      <PageHeader
        title="Organization & Tax Settings"
        subtitle="Manage your workspace business profile, registered GSTIN, portal credentials, and role permissions."
        badge={
          <Badge status={isLinked ? 'VERIFIED' : 'PENDING'} size="sm">
            {isLinked ? `GSTIN: ${user.gstin}` : 'Unlinked GSTIN'}
          </Badge>
        }
      />

      <Tabs
        variant="pills"
        ariaLabel="Organization settings sections"
        tabs={tabItems}
        activeTab={settingsTab}
        onChange={setSettingsTab}
      />

      {settingsTab === 'profile' && (
        <form onSubmit={handleSave} className="space-y-4">
          {successMsg && (
            <div role="status" className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span className="font-medium">{successMsg}</span>
            </div>
          )}

          <ErrorMessage error={errorMsg} onRetry={() => setErrorMsg(null)} />

          <Card>
            <CardHeader>
              <div>
                <CardTitle>Business &amp; GSTIN Profile</CardTitle>
                <CardDescription>
                  Link your 15-digit GSTIN and registered address for tax invoices and GST return filings.
                </CardDescription>
              </div>
              <Badge variant={isLinked ? 'success' : 'warning'} size="sm">
                {isLinked ? `Active: ${user.gstin}` : 'Unlinked GSTIN'}
              </Badge>
            </CardHeader>

            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  id="settings-org-name"
                  label="Organization / Business Name"
                  placeholder="e.g. CandidTax Enterprise Solutions"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                />
                <Input
                  id="settings-trade-name"
                  label="Brand / Trade Name (Optional)"
                  placeholder="e.g. CandidTax"
                  value={tradeNameInput}
                  onChange={(e) => setTradeNameInput(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  id="settings-gstin"
                  label="Registered 15-Digit GSTIN"
                  placeholder="e.g. 33AANCS2882A1ZG"
                  maxLength={15}
                  value={gstinInput}
                  onChange={(e) => {
                    const val = e.target.value.toUpperCase();
                    setGstinInput(val);
                    if (val.length >= 2 && !stateCodeInput) {
                      setStateCodeInput(val.slice(0, 2));
                    }
                  }}
                  helperText={
                    isLinked
                      ? 'Your workspace is linked to this GSTIN.'
                      : 'Enter your 15-character GSTIN to enable live portal sync.'
                  }
                  className="font-mono uppercase"
                />

                <Input
                  id="settings-state-code"
                  label="State Code (2 Digits)"
                  placeholder="e.g. 06 for Haryana, 29 for Karnataka"
                  maxLength={2}
                  value={stateCodeInput}
                  onChange={(e) => setStateCodeInput(e.target.value.replace(/\D/g, ''))}
                  helperText="Determines intra-state (CGST+SGST) vs inter-state (IGST) calculation."
                  className="font-mono uppercase"
                />
              </div>

              <div>
                <label htmlFor="settings-address" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Registered Business Address
                </label>
                <textarea
                  id="settings-address"
                  rows={2}
                  placeholder="e.g. 123 Cyber Park, Sector 29, Gurugram, Haryana - 122001"
                  value={addressInput}
                  onChange={(e) => setAddressInput(e.target.value)}
                  className="w-full text-xs text-slate-900 bg-white rounded-lg border border-slate-300 p-2.5 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
                />
                <p className="mt-1 text-[11px] text-slate-500 mb-0">
                  Displayed on generated tax invoices and filing certificates.
                </p>
              </div>

              <Input
                id="settings-currency"
                label="Reporting Currency"
                value="INR (₹) - Indian Rupee"
                readOnly
                disabled
              />

              <div className="pt-3 border-t border-slate-100 flex justify-end">
                <Button type="submit" variant="primary" size="md" isLoading={saving}>
                  Save Organization Profile
                </Button>
              </div>
            </CardContent>
          </Card>
        </form>
      )}

      {settingsTab === 'roles' && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Role &amp; Access Control (RBAC)</CardTitle>
              <CardDescription>
                Workspace permission tiers and your active role capabilities.
              </CardDescription>
            </div>
            <Badge status={activeRole} size="sm">
              Active Role: {activeRole}
            </Badge>
          </CardHeader>

          <CardContent>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {ROLE_DEFINITIONS.map((r) => {
                const isCurrent = activeRole === r.id;
                return (
                  <div
                    key={r.id}
                    className={`rounded-xl border p-4 transition-colors ${
                      isCurrent
                        ? 'border-emerald-300 bg-emerald-50/40 ring-1 ring-emerald-500/15'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-bold text-slate-900">{r.title}</span>
                      {isCurrent && (
                        <Badge variant="success" size="xs">
                          Current Role
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed mb-3">{r.desc}</p>
                    <ul className="space-y-1 pl-4 mb-0 text-[11px] text-slate-700 list-disc">
                      {r.rights.map((right) => (
                        <li key={right}>{right}</li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {settingsTab === 'subscriptions' && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Subscription &amp; Return Quotas</CardTitle>
              <CardDescription>
                Your workspace subscription plan status and available GST compliance features.
              </CardDescription>
            </div>
            <Badge status={activePlan} size="sm">
              Plan: {activePlan} ({activeStatus})
            </Badge>
          </CardHeader>

          <CardContent className="space-y-5">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-center">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Active Plan Tier
                </div>
                <div className="text-lg font-bold text-slate-900 mt-1">{activePlan}</div>
                <div className="text-[11px] text-emerald-700 font-medium mt-1">
                  Status: {activeStatus}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-center">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  GSTR-1, 2B, 2X &amp; 3B
                </div>
                <div className="text-lg font-bold text-slate-900 mt-1">Included</div>
                <div className="text-[11px] text-slate-600 mt-1">
                  Live sync &amp; EVC return filing
                </div>
              </div>

              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-center">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Access Roles
                </div>
                <div className="text-lg font-bold text-slate-900 mt-1">Multi-Role</div>
                <div className="text-[11px] text-slate-600 mt-1">
                  Owner, Admin, Member &amp; Viewer
                </div>
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-slate-900">Manage Plan &amp; Billing</div>
                <p className="text-xs text-slate-600 mt-0.5 mb-0">
                  Compare plans, upgrade filing quotas, or renew your workspace subscription.
                </p>
              </div>
              <Link to="/pricing" className="no-underline shrink-0">
                <Button variant="primary" size="sm" rightIcon={<ArrowRight className="w-3.5 h-3.5" />}>
                  Open Plans &amp; Billing
                </Button>
              </Link>
            </div>
          </CardContent>
        </Card>
      )}

      {settingsTab === 'portal_rpa' && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>GST Portal Automation Credentials</CardTitle>
              <CardDescription>
                Securely store your gst.gov.in credentials to automate zero-cash Table 6.1 ITC offsets.
              </CardDescription>
            </div>
            <Badge variant="navy" size="sm">
              <Lock className="w-3 h-3 mr-1 inline" />
              AES-256-GCM Encrypted
            </Badge>
          </CardHeader>

          <CardContent className="space-y-4">
            {portalSuccessMsg && (
              <div role="status" className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="font-medium">{portalSuccessMsg}</span>
              </div>
            )}

            <ErrorMessage error={portalErrorMsg} onRetry={() => setPortalErrorMsg(null)} />

            <div className="p-3.5 rounded-xl bg-brand-50/70 border border-brand-200 text-xs text-brand-950 flex items-start gap-2.5">
              <Info className="w-4 h-4 text-brand-700 shrink-0 mt-0.5" />
              <div>
                <strong className="block mb-0.5">Automated Table 6.1 Offset Support</strong>
                <p className="text-slate-700 leading-relaxed mb-0">
                  When filing GSTR-3B with zero cash liability and available ITC, the GST Portal requires posting the ITC offset before EVC submission. Saving credentials here enables automated offset completion without manual portal login.
                </p>
              </div>
            </div>

            <form onSubmit={handleSavePortalCredentials} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Input
                  id="portal-username"
                  label="GST Portal Username / Login ID"
                  required
                  placeholder="e.g. Mahinder_Pal or 06AHYPC8543R1ZC"
                  value={portalUsernameInput}
                  onChange={(e) => setPortalUsernameInput(e.target.value)}
                  helperText="Your login ID used on the official gst.gov.in portal."
                />

                <div>
                  <label htmlFor="portal-password" className="block text-xs font-semibold text-slate-700 mb-1.5">
                    GST Portal Password
                  </label>
                  <div className="relative flex items-center">
                    <input
                      id="portal-password"
                      type={showPortalPassword ? 'text' : 'password'}
                      className="w-full text-xs font-mono text-slate-900 bg-white rounded-lg border border-slate-300 pl-3 pr-10 py-2 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
                      placeholder={
                        user?.hasPortalPassword
                          ? '•••••••••••• (Encrypted & Saved)'
                          : 'Enter gst.gov.in portal password'
                      }
                      value={portalPasswordInput}
                      onChange={(e) => setPortalPasswordInput(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPortalPassword(!showPortalPassword)}
                      aria-label={showPortalPassword ? 'Hide portal password' : 'Show portal password'}
                      className="absolute right-2.5 p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      {showPortalPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500 mb-0">
                    {user?.hasPortalPassword
                      ? 'Password saved and encrypted. Enter a new password only if changing it.'
                      : 'Required only if enabling automated zero-cash Table 6.1 offset.'}
                  </p>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="text-xs">
                  <div className="font-semibold text-slate-900">Credential Vault &amp; Browser Session Status</div>
                  <div className="text-slate-600">
                    Encrypted with AES-256-GCM before storage; or sign in directly via the In-App CAPTCHA modal for live portal cookies.
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={user?.hasPortalPassword ? 'success' : 'warning'} size="sm">
                    {user?.hasPortalPassword ? 'Password Configured' : 'Password Not Configured'}
                  </Badge>
                  <Badge variant={user?.portalCookiesSynced ? 'success' : 'neutral'} size="sm">
                    {user?.portalCookiesSynced ? 'Portal Session Synced' : 'Session Not Synced'}
                  </Badge>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowPortalCaptchaModal(true)}
                    disabled={savingPortal}
                    leftIcon={<Globe className="w-3.5 h-3.5 text-indigo-600" />}
                  >
                    Connect via CAPTCHA Login
                  </Button>
                  {user?.hasPortalPassword && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setShowClearPasswordConfirm(true)}
                      disabled={savingPortal}
                      leftIcon={<Trash2 className="w-3.5 h-3.5 text-rose-600" />}
                      className="text-rose-700 border-rose-200 hover:bg-rose-50"
                    >
                      Remove Saved Password
                    </Button>
                  )}
                </div>

                <Button type="submit" variant="primary" size="md" isLoading={savingPortal}>
                  Save &amp; Encrypt Credentials
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      <ConfirmDialog
        isOpen={showClearPasswordConfirm}
        title="Remove Saved Portal Password"
        message="Are you sure you want to remove the encrypted GST portal password? Automated Table 6.1 offsets will require re-entering your credentials later."
        confirmLabel="Remove Password"
        cancelLabel="Cancel"
        isDestructive={true}
        isLoading={savingPortal}
        onConfirm={confirmClearPortalPassword}
        onCancel={() => setShowClearPasswordConfirm(false)}
      />

      {showPortalCaptchaModal && (
        <Suspense fallback={null}>
          <PortalLoginCaptchaModal
            isOpen={showPortalCaptchaModal}
            onClose={() => setShowPortalCaptchaModal(false)}
            onSuccess={(res) => {
              setShowPortalCaptchaModal(false);
              setPortalErrorMsg(null);
              setPortalSuccessMsg(res?.message || 'GST Portal session connected via CAPTCHA.');
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
