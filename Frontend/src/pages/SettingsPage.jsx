import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { updateWorkspace } from '../api/auth.api';
import { isValidGstin } from '../utils/validators';

export default function SettingsPage() {
  const { user, checkAuth } = useAuth();

  const [orgName, setOrgName] = useState('');
  const [tradeNameInput, setTradeNameInput] = useState('');
  const [gstinInput, setGstinInput] = useState('');
  const [addressInput, setAddressInput] = useState('');
  const [stateCodeInput, setStateCodeInput] = useState('');
  const [invoicePrefix, setInvoicePrefix] = useState('INV-YYYYMM-');
  const [paymentTerms, setPaymentTerms] = useState('Due on Receipt');

  // GST Portal RPA Credentials
  const [portalUsernameInput, setPortalUsernameInput] = useState('');
  const [portalPasswordInput, setPortalPasswordInput] = useState('');
  const [showPortalPassword, setShowPortalPassword] = useState(false);
  const [savingPortal, setSavingPortal] = useState(false);
  const [portalSuccessMsg, setPortalSuccessMsg] = useState(null);
  const [portalErrorMsg, setPortalErrorMsg] = useState(null);

  const [saving, setSaving] = useState(false);
  const [successMsg, setSuccessMsg] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);

  // Tab navigation state
  const [settingsTab, setSettingsTab] = useState('profile');

  const userSyncKey = user
    ? `${user.workspaceId || ''}|${user.gstin || ''}|${user.workspaceName || user.name || ''}|${user.tradeName || ''}|${user.address || ''}|${user.stateCode || ''}|${user.gstPortalUsername || ''}`
    : '';
  const [prevUserSyncKey, setPrevUserSyncKey] = useState('');
  if (user && userSyncKey !== prevUserSyncKey) {
    setPrevUserSyncKey(userSyncKey);
    if (user.gstin) setGstinInput(user.gstin);
    if (user.workspaceName || user.name) setOrgName(user.workspaceName || user.name);
    if (user.tradeName) setTradeNameInput(user.tradeName);
    if (user.address) setAddressInput(user.address);
    if (user.stateCode) setStateCodeInput(user.stateCode);

    if (user.gstPortalUsername) {
      setPortalUsernameInput(user.gstPortalUsername);
    } else if (user.gstin) {
      setPortalUsernameInput(user.gstin);
    }
  }

  const handleSave = async (e) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const cleanGstin = gstinInput.trim().toUpperCase();

    if (cleanGstin && !isValidGstin(cleanGstin)) {
      setErrorMsg('Invalid GSTIN format. Must be 15 alphanumeric characters (e.g. 33AANCS2882A1ZG).');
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
      setSuccessMsg('Organization profile, registered address & GSTIN updated successfully.');
      await checkAuth().catch(() => {});
    } catch (err) {
      setErrorMsg(err.message || 'Failed to update organization details.');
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
      setPortalErrorMsg('GST Portal username or GSTIN is required.');
      return;
    }

    setSavingPortal(true);
    try {
      await updateWorkspace({
        gstPortalUsername: cleanUsername,
        gstPortalPassword: portalPasswordInput ? portalPasswordInput : undefined,
      });
      setPortalSuccessMsg('GST Portal automation credentials saved & encrypted with AES-256-GCM successfully.');
      setPortalPasswordInput('');
      await checkAuth().catch(() => {});
    } catch (err) {
      setPortalErrorMsg(err.message || 'Failed to update portal credentials.');
    } finally {
      setSavingPortal(false);
    }
  };

  const handleClearPortalPassword = async () => {
    if (!window.confirm('Are you sure you want to remove the saved GST portal password?')) return;
    setPortalErrorMsg(null);
    setPortalSuccessMsg(null);
    setSavingPortal(true);
    try {
      await updateWorkspace({
        gstPortalPassword: '',
      });
      setPortalSuccessMsg('Saved GST Portal password removed.');
      setPortalPasswordInput('');
      await checkAuth().catch(() => {});
    } catch (err) {
      setPortalErrorMsg(err.message || 'Failed to clear portal password.');
    } finally {
      setSavingPortal(false);
    }
  };

  const isLinked = Boolean(user?.gstin);

  const ROLE_DEFINITIONS = [
    {
      id: 'OWNER',
      title: '👑 Workspace Owner',
      desc: 'Full administrative authority. Manages all users, views billing and payments for subscriptions, configures company GSTIN, and oversees statutory filings.',
      badgeClass: 'bg-success text-white',
      rights: ['Manage all users', 'View subscription payments', 'Delete workspace', 'Full filing authority']
    },
    {
      id: 'ADMIN',
      title: '🛡️ Organization Admin',
      desc: 'User & role access management, company profiles, invoice series numbering, and team member permissions.',
      badgeClass: 'bg-primary text-white',
      rights: ['User & role management', 'Sales & purchase management', 'ITC reconciliation', 'Export data']
    },
    {
      id: 'MEMBER',
      title: '👤 Member / Operator',
      desc: 'View GSTR-1, GSTR-2B, and GSTR-3B, create sales invoices & purchase bills, and file GST returns according to the active subscription plan.',
      badgeClass: 'bg-secondary text-white',
      rights: ['View GSTR-1, 2B, 3B', 'Create invoices & bills', 'File GST per plan quota', 'Download reports']
    }
  ];

  return (
    <div>
      <div className="zoho-page-header">
        <h1 className="fw-bold fs-4 text-dark mb-1">Organization & Tax Settings</h1>
        <p className="text-secondary small mb-0">
          Manage your business profile, registered GSTIN, invoice prefixes, and team access roles.
        </p>
      </div>

      <div className="zoho-page-body" style={{ maxWidth: '850px' }}>
        {/* Status Alert Banner */}
        {successMsg && (
          <div className="alert alert-success d-flex align-items-center gap-2 py-2.5 px-3 mb-4 rounded-3 shadow-xs">
            <span className="fs-5">✅</span>
            <div className="small fw-semibold">{successMsg}</div>
          </div>
        )}

        {errorMsg && (
          <div className="alert alert-danger d-flex align-items-center gap-2 py-2.5 px-3 mb-4 rounded-3 shadow-xs">
            <span className="fs-5">⚠️</span>
            <div className="small fw-semibold">{errorMsg}</div>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="d-flex gap-2 mb-4 pb-1 flex-wrap">
          <button
            type="button"
            className={`btn btn-sm px-3.5 py-1.5 rounded-pill fw-semibold shadow-xs d-flex align-items-center gap-1.5 ${
              settingsTab === 'profile' ? 'btn-primary' : 'btn-light border text-secondary'
            }`}
            onClick={() => setSettingsTab('profile')}
          >
            <span>🏢</span> Business Profile & GSTIN
          </button>
          <button
            type="button"
            className={`btn btn-sm px-3.5 py-1.5 rounded-pill fw-semibold shadow-xs d-flex align-items-center gap-1.5 ${
              settingsTab === 'roles' ? 'btn-primary' : 'btn-light border text-secondary'
            }`}
            onClick={() => setSettingsTab('roles')}
          >
            <span>🛡️</span> Role & Access Control (RBAC)
          </button>
          <button
            type="button"
            className={`btn btn-sm px-3.5 py-1.5 rounded-pill fw-semibold shadow-xs d-flex align-items-center gap-1.5 ${
              settingsTab === 'subscriptions' ? 'btn-primary' : 'btn-light border text-secondary'
            }`}
            onClick={() => setSettingsTab('subscriptions')}
          >
            <span>💳</span> Subscriptions & Plan Quotas
          </button>
          <button
            type="button"
            className={`btn btn-sm px-3.5 py-1.5 rounded-pill fw-semibold shadow-xs d-flex align-items-center gap-1.5 ${
              settingsTab === 'portal_rpa' ? 'btn-primary' : 'btn-light border text-secondary'
            }`}
            onClick={() => setSettingsTab('portal_rpa')}
          >
            <span>🤖</span> GST Portal Automation (RPA)
            {user?.hasPortalPassword && (
              <span className="badge bg-success text-white ms-1" style={{ fontSize: '0.65rem' }}>
                Active
              </span>
            )}
          </button>
        </div>

        {settingsTab === 'profile' && (
          <form onSubmit={handleSave}>
            <div className="card border shadow-sm bg-white p-4 mb-4">
              <div className="d-flex align-items-center justify-content-between mb-3 pb-2 border-bottom">
                <div>
                  <h2 className="fs-6 fw-bold text-dark mb-0.5">Business & GSTIN Profile</h2>
                  <p className="text-muted small mb-0">
                    Link your 15-digit GSTIN to this workspace to enable automated billing, tax calculations, and return filings.
                  </p>
                </div>
                <span className={`badge px-2.5 py-1.5 rounded-pill ${isLinked ? 'bg-success-subtle text-success border border-success' : 'bg-warning-subtle text-dark border border-warning'}`}>
                  {isLinked ? `✓ Active: ${user.gstin}` : '⚠️ Unlinked GSTIN'}
                </span>
              </div>

            <div className="row g-3">
              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">
                  Organization / Business Name
                </label>
                <input
                  type="text"
                  className="form-control"
                  placeholder="e.g. CandidTax Enterprise Solutions"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                />
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">
                  Brand / Trade Name (Optional)
                </label>
                <input
                  type="text"
                  className="form-control"
                  placeholder="e.g. CandidTax"
                  value={tradeNameInput}
                  onChange={(e) => setTradeNameInput(e.target.value)}
                />
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">
                  Registered 15-Digit GSTIN
                </label>
                <input
                  type="text"
                  className="form-control font-monospace text-uppercase"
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
                />
                <div className="form-text small text-muted">
                  {isLinked
                    ? 'Your organization is linked with this GSTIN.'
                    : 'Enter your 15-character GSTIN to link it to your account.'}
                </div>
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">
                  State Code (2 Digits)
                </label>
                <input
                  type="text"
                  className="form-control font-monospace text-uppercase"
                  placeholder="e.g. 06 for Haryana, 29 for Karnataka"
                  maxLength={2}
                  value={stateCodeInput}
                  onChange={(e) => setStateCodeInput(e.target.value)}
                />
                <div className="form-text small text-muted">
                  Determines intra-state vs inter-state tax on invoices.
                </div>
              </div>

              <div className="col-12">
                <label className="form-label small fw-semibold text-secondary">
                  Registered Business Address (Shows on Invoices)
                </label>
                <textarea
                  className="form-control"
                  rows={2}
                  placeholder="e.g. 123 Cyber Park, Sector 29, Gurugram, Haryana - 122001"
                  value={addressInput}
                  onChange={(e) => setAddressInput(e.target.value)}
                />
                <div className="form-text small text-muted">
                  This address is printed directly on your official tax invoices.
                </div>
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">Default Currency</label>
                <input type="text" className="form-control bg-light" value="INR (₹) - Indian Rupee" readOnly />
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">Invoice Number Prefix</label>
                <input
                  type="text"
                  className="form-control font-monospace"
                  value={invoicePrefix}
                  onChange={(e) => setInvoicePrefix(e.target.value)}
                />
              </div>

              <div className="col-12 col-md-6">
                <label className="form-label small fw-semibold text-secondary">Default Payment Terms</label>
                <select
                  className="form-select"
                  value={paymentTerms}
                  onChange={(e) => setPaymentTerms(e.target.value)}
                >
                  <option value="Due on Receipt">Due on Receipt</option>
                  <option value="Net 15">Net 15 Days</option>
                  <option value="Net 30">Net 30 Days</option>
                  <option value="Net 60">Net 60 Days</option>
                </select>
              </div>
            </div>

            <div className="mt-4 pt-3 border-top text-end">
              <button
                type="submit"
                className="btn btn-primary btn-sm px-4 fw-semibold shadow-xs"
                disabled={saving}
              >
                {saving ? 'Saving...' : 'Save Organization & Link GSTIN'}
              </button>
            </div>
          </div>
        </form>
      )}

        {/* Role & Access Control Section */}
        {settingsTab === 'roles' && (
          <div className="card border shadow-sm bg-white p-4 mb-4" id="rbac-section">
            <div className="d-flex align-items-center justify-content-between mb-3 pb-2 border-bottom flex-wrap gap-2">
              <div>
                <h2 className="fs-6 fw-bold text-dark mb-0.5">Role & Access Control (RBAC)</h2>
                <p className="text-muted small mb-0">
                  Overview of workspace roles and your current permissions tier.
                </p>
              </div>
              <span className="badge bg-success-subtle text-success border border-success px-2.5 py-1.5 rounded-pill fw-semibold">
                Active Role: {user?.workspaceRole || 'OWNER'}
              </span>
            </div>

            <div className="row g-3">
              {ROLE_DEFINITIONS.map((r) => {
                const isCurrent = (user?.workspaceRole || 'OWNER') === r.id;
                return (
                  <div key={r.id} className="col-12 col-sm-6">
                    <div
                      className={`border rounded-3 p-3 h-100 ${
                        isCurrent
                          ? 'border-success bg-success-subtle bg-opacity-25 shadow-xs'
                          : 'bg-white border-light-subtle'
                      }`}
                    >
                      <div className="d-flex align-items-center justify-content-between mb-1.5">
                        <span className="fw-bold text-dark small">{r.title}</span>
                        {isCurrent && (
                          <span className="badge bg-success text-white" style={{ fontSize: '0.7rem' }}>
                            ✓ Current Role
                          </span>
                        )}
                      </div>
                      <p className="text-secondary small mb-0" style={{ fontSize: '0.78rem', lineHeight: 1.45 }}>
                        {r.desc}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Subscriptions & Plan Quotas Section (Image 4 Blueprint) */}
        {settingsTab === 'subscriptions' && (
          <div className="card border shadow-sm bg-white p-4 mb-4" id="subscription-section">
            <div className="d-flex align-items-center justify-content-between mb-3 pb-2 border-bottom flex-wrap gap-2">
              <div>
                <h2 className="fs-6 fw-bold text-dark mb-0.5">Subscription & Filing Quotas</h2>
                <p className="text-muted small mb-0">
                  Manage active plan features, GST return filing quotas, and member access tiers.
                </p>
              </div>
              <span className="badge bg-primary px-3 py-1.5 rounded-pill fw-semibold">
                Active Plan: Enterprise Pro
              </span>
            </div>

            <div className="row g-3 mb-4">
              <div className="col-12 col-md-4">
                <div className="p-3 bg-light border rounded-3 text-center">
                  <div className="text-muted text-[11px] fw-bold uppercase">Monthly Invoices</div>
                  <div className="fs-4 fw-bold text-dark mt-1">Unlimited</div>
                  <div className="text-success small fw-medium mt-1">✓ Active Quota</div>
                </div>
              </div>
              <div className="col-12 col-md-4">
                <div className="p-3 bg-light border rounded-3 text-center">
                  <div className="text-muted text-[11px] fw-bold uppercase">GSTR-1, 2B, 3B Returns</div>
                  <div className="fs-4 fw-bold text-dark mt-1">Included</div>
                  <div className="text-success small fw-medium mt-1">✓ Sandbox & Live Filing</div>
                </div>
              </div>
              <div className="col-12 col-md-4">
                <div className="p-3 bg-light border rounded-3 text-center">
                  <div className="text-muted text-[11px] fw-bold uppercase">Workspace Members</div>
                  <div className="fs-4 fw-bold text-dark mt-1">10 Seats</div>
                  <div className="text-primary small fw-medium mt-1">Owner, Admin & Members</div>
                </div>
              </div>
            </div>

            <div className="p-3 bg-slate-50 border rounded-3">
              <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
                <div>
                  <strong className="text-dark d-block">Manage Payments & Invoices</strong>
                  <span className="small text-muted">
                    Workspace Owners have exclusive access to view subscription payments, invoice history, and billing receipts.
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-outline-primary btn-sm px-3 fw-semibold"
                  onClick={() => alert('Subscription billing is active. In Sandbox/Enterprise mode, unlimited returns are enabled.')}
                >
                  View Payment History
                </button>
              </div>
            </div>
          </div>
        )}

        {/* GST Portal Automation (RPA) Section */}
        {settingsTab === 'portal_rpa' && (
          <div className="card border shadow-sm bg-white p-4 mb-4" id="portal-rpa-section">
            <div className="d-flex align-items-center justify-content-between mb-3 pb-2 border-bottom flex-wrap gap-2">
              <div>
                <h2 className="fs-6 fw-bold text-dark mb-0.5">🤖 GST Portal Automation & RPA Credentials</h2>
                <p className="text-muted small mb-0">
                  Save your official gst.gov.in credentials securely to enable fully automatic Table 6.1 ITC ledger offset.
                </p>
              </div>
              <span className="badge bg-dark-subtle text-dark border px-2.5 py-1.5 rounded-pill fw-semibold">
                🔒 AES-256-GCM Vault
              </span>
            </div>

            {portalSuccessMsg && (
              <div className="alert alert-success d-flex align-items-center gap-2 py-2.5 px-3 mb-3 rounded-3 shadow-xs">
                <span className="fs-5">✅</span>
                <div className="small fw-semibold">{portalSuccessMsg}</div>
              </div>
            )}

            {portalErrorMsg && (
              <div className="alert alert-danger d-flex align-items-center gap-2 py-2.5 px-3 mb-3 rounded-3 shadow-xs">
                <span className="fs-5">⚠️</span>
                <div className="small fw-semibold">{portalErrorMsg}</div>
              </div>
            )}

            <div className="alert alert-info py-2.5 px-3 mb-4 rounded-3 small">
              <div className="fw-bold mb-1">💡 Zero-Touch GSTR-3B Automation</div>
              When filing GSTR-3B with ₹0 cash liability and positive Input Tax Credit (ITC), the GST Portal requires posting credit to the ledger in Table 6.1 before filing can succeed (otherwise returning error <code>RT-3BAS1109</code>). By saving credentials here, our Playwright RPA engine automatically logs in, handles the offset on gst.gov.in, and caches session cookies so you never need to visit the portal manually.
            </div>

            <form onSubmit={handleSavePortalCredentials}>
              <div className="row g-3">
                <div className="col-12 col-md-6">
                  <label className="form-label small fw-semibold text-secondary">
                    GST Portal Username / Login ID
                  </label>
                  <input
                    type="text"
                    className="form-control"
                    placeholder="e.g. Mahinder_Pal or 06AHYPC8543R1ZC"
                    value={portalUsernameInput}
                    onChange={(e) => setPortalUsernameInput(e.target.value)}
                    required
                  />
                  <div className="form-text small text-muted">
                    Your login ID used on the official gst.gov.in portal.
                  </div>
                </div>

                <div className="col-12 col-md-6">
                  <label className="form-label small fw-semibold text-secondary">
                    GST Portal Password
                  </label>
                  <div className="input-group">
                    <input
                      type={showPortalPassword ? 'text' : 'password'}
                      className="form-control font-monospace"
                      placeholder={user?.hasPortalPassword ? '•••••••••••• (Password configured & encrypted)' : 'Enter gst.gov.in portal password'}
                      value={portalPasswordInput}
                      onChange={(e) => setPortalPasswordInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-outline-secondary"
                      onClick={() => setShowPortalPassword(!showPortalPassword)}
                      title={showPortalPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPortalPassword ? '🙈' : '👁️'}
                    </button>
                  </div>
                  <div className="form-text small text-muted">
                    {user?.hasPortalPassword
                      ? '✓ Password is saved and encrypted with AES-256-GCM. Enter a new password only to change it.'
                      : 'Enter password to enable automatic zero-tax Table 6.1 offset.'}
                  </div>
                </div>

                <div className="col-12">
                  <div className="p-3 bg-light rounded-3 border">
                    <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
                      <div>
                        <div className="small fw-bold text-dark">Enterprise Security & Encryption Guarantee</div>
                        <div className="small text-secondary">
                          Your password is encrypted with 256-bit AES-GCM before writing to the database. Plaintext passwords are never stored or transmitted in API responses.
                        </div>
                      </div>
                      <span className={`badge px-2.5 py-1.5 rounded-pill ${user?.hasPortalPassword ? 'bg-success text-white' : 'bg-warning-subtle text-dark border border-warning'}`}>
                        {user?.hasPortalPassword ? '✓ Password Configured' : '⚠️ Password Not Configured'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-4 pt-3 border-top d-flex justify-content-between align-items-center flex-wrap gap-2">
                {user?.hasPortalPassword ? (
                  <button
                    type="button"
                    className="btn btn-outline-danger btn-sm px-3"
                    onClick={handleClearPortalPassword}
                    disabled={savingPortal}
                  >
                    Remove Saved Password
                  </button>
                ) : <span />}

                <button
                  type="submit"
                  className="btn btn-primary btn-sm px-4 fw-semibold shadow-xs"
                  disabled={savingPortal}
                >
                  {savingPortal ? 'Encrypting & Saving...' : 'Save & Encrypt Credentials'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}


