import { useState, useEffect, useMemo } from 'react';
import {
  X,
  Save,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Info
} from 'lucide-react';
import Button from '../ui/Button';
import { saveGstr3b, getGstr3bAutoLiab } from '../../api/returns.api';
import { formatCurrency, formatPeriod } from '../../utils/format';

const round2 = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
};

const nonNeg = (v) => Math.max(0, round2(v));

const findByTy = (arr, ty) => {
  if (!Array.isArray(arr)) return null;
  return arr.find((item) => String(item?.ty || '').toUpperCase() === ty) || null;
};

function buildInitialForm(gstr3bData, fallback = {}) {
  const sup = gstr3bData?.sup_details || {};
  const itc = gstr3bData?.itc_elg || {};
  const inward = gstr3bData?.inward_sup?.isup_details || [];
  const intr = gstr3bData?.intr_ltfee?.intr_details || {};
  const ltfee = gstr3bData?.intr_ltfee?.ltfee_details || {};

  const avlOf = (ty) => findByTy(itc.itc_avl, ty) || {};
  const revOf = (ty) => findByTy(itc.itc_rev, ty) || {};
  const inelgOf = (ty) => findByTy(itc.itc_inelg, ty) || {};
  const inwOf = (ty) => findByTy(inward, ty) || {};

  const hasPortalOsupDet = Boolean(sup.osup_det);
  const hasPortalIsupRev = Boolean(sup.isup_rev);
  const hasPortalItc = Array.isArray(itc.itc_avl) && itc.itc_avl.length > 0;

  const fbOut = fallback.outwardHeads || {};
  const fbRcm = fallback.rcmHeads || {};
  const fbItc = fallback.itcHeads || {};

  return {
    sup31a: {
      txval: nonNeg(hasPortalOsupDet ? sup.osup_det.txval : fbOut.taxable),
      iamt: nonNeg(hasPortalOsupDet ? sup.osup_det.iamt : fbOut.igst),
      camt: nonNeg(hasPortalOsupDet ? sup.osup_det.camt : fbOut.cgst),
      samt: nonNeg(hasPortalOsupDet ? sup.osup_det.samt : fbOut.sgst),
      csamt: nonNeg(hasPortalOsupDet ? sup.osup_det.csamt : fbOut.cess)
    },
    sup31b: {
      txval: nonNeg(sup.osup_zero?.txval),
      iamt: nonNeg(sup.osup_zero?.iamt),
      csamt: nonNeg(sup.osup_zero?.csamt)
    },
    sup31c: {
      txval: nonNeg(sup.osup_nil_exmp?.txval)
    },
    sup31d: {
      txval: nonNeg(hasPortalIsupRev ? sup.isup_rev.txval : fbRcm.taxable),
      iamt: nonNeg(hasPortalIsupRev ? sup.isup_rev.iamt : fbRcm.igst),
      camt: nonNeg(hasPortalIsupRev ? sup.isup_rev.camt : fbRcm.cgst),
      samt: nonNeg(hasPortalIsupRev ? sup.isup_rev.samt : fbRcm.sgst),
      csamt: nonNeg(hasPortalIsupRev ? sup.isup_rev.csamt : fbRcm.cess)
    },
    sup31e: {
      txval: nonNeg(sup.osup_nongst?.txval)
    },
    itcAvl: {
      IMPG: { iamt: nonNeg(avlOf('IMPG').iamt), camt: 0, samt: 0, csamt: nonNeg(avlOf('IMPG').csamt) },
      IMPS: { iamt: nonNeg(avlOf('IMPS').iamt), camt: 0, samt: 0, csamt: nonNeg(avlOf('IMPS').csamt) },
      ISRC: {
        iamt: nonNeg(avlOf('ISRC').iamt),
        camt: nonNeg(avlOf('ISRC').camt),
        samt: nonNeg(avlOf('ISRC').samt),
        csamt: nonNeg(avlOf('ISRC').csamt)
      },
      ISD: {
        iamt: nonNeg(avlOf('ISD').iamt),
        camt: nonNeg(avlOf('ISD').camt),
        samt: nonNeg(avlOf('ISD').samt),
        csamt: nonNeg(avlOf('ISD').csamt)
      },
      OTH: {
        iamt: nonNeg(hasPortalItc ? avlOf('OTH').iamt : fbItc.igst),
        camt: nonNeg(hasPortalItc ? avlOf('OTH').camt : fbItc.cgst),
        samt: nonNeg(hasPortalItc ? avlOf('OTH').samt : fbItc.sgst),
        csamt: nonNeg(hasPortalItc ? avlOf('OTH').csamt : fbItc.cess)
      }
    },
    itcRev: {
      RUL: {
        iamt: nonNeg(revOf('RUL').iamt),
        camt: nonNeg(revOf('RUL').camt),
        samt: nonNeg(revOf('RUL').samt),
        csamt: nonNeg(revOf('RUL').csamt)
      },
      OTH: {
        iamt: nonNeg(revOf('OTH').iamt),
        camt: nonNeg(revOf('OTH').camt),
        samt: nonNeg(revOf('OTH').samt),
        csamt: nonNeg(revOf('OTH').csamt)
      }
    },
    itcInelg: {
      RUL: {
        iamt: nonNeg(inelgOf('RUL').iamt),
        camt: nonNeg(inelgOf('RUL').camt),
        samt: nonNeg(inelgOf('RUL').samt),
        csamt: nonNeg(inelgOf('RUL').csamt)
      },
      OTH: {
        iamt: nonNeg(inelgOf('OTH').iamt),
        camt: nonNeg(inelgOf('OTH').camt),
        samt: nonNeg(inelgOf('OTH').samt),
        csamt: nonNeg(inelgOf('OTH').csamt)
      }
    },
    inward5: {
      GST: { inter: nonNeg(inwOf('GST').inter), intra: nonNeg(inwOf('GST').intra) },
      NONGST: { inter: nonNeg(inwOf('NONGST').inter), intra: nonNeg(inwOf('NONGST').intra) }
    },
    intr: {
      iamt: nonNeg(intr.iamt),
      camt: nonNeg(intr.camt),
      samt: nonNeg(intr.samt),
      csamt: nonNeg(intr.csamt)
    },
    ltfee: {
      camt: nonNeg(ltfee.camt),
      samt: nonNeg(ltfee.samt)
    }
  };
}

function AmountInput({ value, onChange, disabled = false, label }) {
  return (
    <input
      type="number"
      min="0"
      step="0.01"
      disabled={disabled}
      aria-label={label}
      value={value === 0 ? '0' : (value ?? '')}
      onChange={(e) => {
        const raw = e.target.value;
        if (raw === '') {
          onChange(0);
          return;
        }
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) {
          onChange(parsed);
        }
      }}
      onBlur={(e) => {
        const parsed = Number(e.target.value);
        onChange(Number.isFinite(parsed) && parsed >= 0 ? round2(parsed) : 0);
      }}
      className={`w-full min-w-[82px] px-2 py-1.5 rounded-md border text-right font-mono text-xs transition-colors ${
        disabled
          ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
          : 'bg-white border-slate-300 text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600'
      }`}
    />
  );
}

export default function Gstr3bTableEditorModal({
  isOpen,
  onClose,
  gstin,
  period,
  gstr3bData = null,
  fallbackHeads = {},
  isOffsetOrFiled = false,
  onSaved
}) {
  const [activeTab, setActiveTab] = useState('t31'); // 't31' | 't4' | 't5'
  const [form, setForm] = useState(() => buildInitialForm(gstr3bData, fallbackHeads));
  const [saving, setSaving] = useState(false);
  const [loadingAutoLiab, setLoadingAutoLiab] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);

  const syncKey = `${Boolean(isOpen)}:${period || ''}:${gstr3bData?.fetchedAt || ''}`;
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey);
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    if (isOpen) {
      setForm(buildInitialForm(gstr3bData, fallbackHeads));
      setError(null);
      setSuccess(null);
    }
  }

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, saving, onClose]);

  const netItc = useMemo(() => {
    const heads = ['iamt', 'camt', 'samt', 'csamt'];
    const out = {};
    for (const h of heads) {
      const gross = Object.values(form.itcAvl).reduce((acc, row) => acc + nonNeg(row[h]), 0);
      const rev = Object.values(form.itcRev).reduce((acc, row) => acc + nonNeg(row[h]), 0);
      out[h] = round2(Math.max(0, gross - rev));
    }
    return out;
  }, [form.itcAvl, form.itcRev]);

  const totalOutwardAndRcmTax = useMemo(() => {
    return round2(
      nonNeg(form.sup31a.iamt) +
      nonNeg(form.sup31a.camt) +
      nonNeg(form.sup31a.samt) +
      nonNeg(form.sup31a.csamt) +
      nonNeg(form.sup31b.iamt) +
      nonNeg(form.sup31b.csamt) +
      nonNeg(form.sup31d.iamt) +
      nonNeg(form.sup31d.camt) +
      nonNeg(form.sup31d.samt) +
      nonNeg(form.sup31d.csamt)
    );
  }, [form.sup31a, form.sup31b, form.sup31d]);

  const totalNetItc = useMemo(
    () => round2(netItc.iamt + netItc.camt + netItc.samt + netItc.csamt),
    [netItc]
  );

  if (!isOpen) return null;

  const updateSup = (key, field, value) => {
    setForm((prev) => ({
      ...prev,
      [key]: { ...prev[key], [field]: value }
    }));
  };

  const updateItcRow = (group, ty, field, value) => {
    setForm((prev) => ({
      ...prev,
      [group]: {
        ...prev[group],
        [ty]: { ...prev[group][ty], [field]: value }
      }
    }));
  };

  const handleLoadAutoLiab = async () => {
    setLoadingAutoLiab(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await getGstr3bAutoLiab(period);
      const doc = res?.data?.r3bautopop || res?.r3bautopop || res?.data || res || {};
      const sup = doc?.sup_details;
      const itc = doc?.itc_elg;
      if (!sup && !itc) {
        setError('No auto-populated GSTR-1 / GSTR-2B liability found on portal for this period.');
        return;
      }
      setForm((prev) => buildInitialForm({
        ...gstr3bData,
        sup_details: sup || gstr3bData?.sup_details,
        itc_elg: itc || gstr3bData?.itc_elg
      }, {
        outwardHeads: prev.sup31a,
        rcmHeads: prev.sup31d
      }));
      setSuccess('Auto-populated values from portal (AUTOLIAB) loaded into editor. Review and click Save to Portal.');
    } catch (err) {
      setError(err?.message || 'Unable to load auto-populated liability (AUTOLIAB) from GST portal.');
    } finally {
      setLoadingAutoLiab(false);
    }
  };

  const buildRetSavePayload = () => {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const hasInward5 =
      nonNeg(form.inward5.GST.inter) > 0 ||
      nonNeg(form.inward5.GST.intra) > 0 ||
      nonNeg(form.inward5.NONGST.inter) > 0 ||
      nonNeg(form.inward5.NONGST.intra) > 0;

    const hasLtfee = nonNeg(form.ltfee.camt) > 0 || nonNeg(form.ltfee.samt) > 0;

    return {
      gstin: cleanGstin,
      ret_period: period,
      sup_details: {
        osup_det: {
          txval: nonNeg(form.sup31a.txval),
          iamt: nonNeg(form.sup31a.iamt),
          camt: nonNeg(form.sup31a.camt),
          samt: nonNeg(form.sup31a.samt),
          csamt: nonNeg(form.sup31a.csamt)
        },
        osup_zero: {
          txval: nonNeg(form.sup31b.txval),
          iamt: nonNeg(form.sup31b.iamt),
          csamt: nonNeg(form.sup31b.csamt)
        },
        osup_nil_exmp: {
          txval: nonNeg(form.sup31c.txval)
        },
        isup_rev: {
          txval: nonNeg(form.sup31d.txval),
          iamt: nonNeg(form.sup31d.iamt),
          camt: nonNeg(form.sup31d.camt),
          samt: nonNeg(form.sup31d.samt),
          csamt: nonNeg(form.sup31d.csamt)
        },
        osup_nongst: {
          txval: nonNeg(form.sup31e.txval)
        }
      },
      inter_sup:
        gstr3bData?.inter_sup && typeof gstr3bData.inter_sup === 'object'
          ? {
              comp_details: Array.isArray(gstr3bData.inter_sup.comp_details) ? gstr3bData.inter_sup.comp_details : [],
              uin_details: Array.isArray(gstr3bData.inter_sup.uin_details) ? gstr3bData.inter_sup.uin_details : [],
              unreg_details: Array.isArray(gstr3bData.inter_sup.unreg_details) ? gstr3bData.inter_sup.unreg_details : []
            }
          : { comp_details: [], uin_details: [], unreg_details: [] },
      ...(gstr3bData?.eco_dtls ? { eco_dtls: gstr3bData.eco_dtls } : {}),
      itc_elg: {
        itc_avl: ['IMPG', 'IMPS', 'ISRC', 'ISD', 'OTH'].map((ty) => ({
          ty,
          iamt: nonNeg(form.itcAvl[ty].iamt),
          camt: ty === 'IMPG' || ty === 'IMPS' ? 0 : nonNeg(form.itcAvl[ty].camt),
          samt: ty === 'IMPG' || ty === 'IMPS' ? 0 : nonNeg(form.itcAvl[ty].samt),
          csamt: nonNeg(form.itcAvl[ty].csamt)
        })),
        itc_rev: ['RUL', 'OTH'].map((ty) => ({
          ty,
          iamt: nonNeg(form.itcRev[ty].iamt),
          camt: nonNeg(form.itcRev[ty].camt),
          samt: nonNeg(form.itcRev[ty].samt),
          csamt: nonNeg(form.itcRev[ty].csamt)
        })),
        itc_net: {
          iamt: netItc.iamt,
          camt: netItc.camt,
          samt: netItc.samt,
          csamt: netItc.csamt
        },
        itc_inelg: ['RUL', 'OTH'].map((ty) => ({
          ty,
          iamt: nonNeg(form.itcInelg[ty].iamt),
          camt: nonNeg(form.itcInelg[ty].camt),
          samt: nonNeg(form.itcInelg[ty].samt),
          csamt: nonNeg(form.itcInelg[ty].csamt)
        }))
      },
      inward_sup: {
        isup_details: hasInward5
          ? [
              { ty: 'GST', inter: nonNeg(form.inward5.GST.inter), intra: nonNeg(form.inward5.GST.intra) },
              { ty: 'NONGST', inter: nonNeg(form.inward5.NONGST.inter), intra: nonNeg(form.inward5.NONGST.intra) }
            ]
          : []
      },
      intr_ltfee: {
        intr_details: {
          iamt: nonNeg(form.intr.iamt),
          camt: nonNeg(form.intr.camt),
          samt: nonNeg(form.intr.samt),
          csamt: nonNeg(form.intr.csamt)
        },
        ...(hasLtfee
          ? {
              ltfee_details: {
                camt: nonNeg(form.ltfee.camt),
                samt: nonNeg(form.ltfee.samt)
              }
            }
          : {})
      }
    };
  };

  const handleSaveToPortal = async () => {
    if (saving || isOffsetOrFiled) return;
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const payload = buildRetSavePayload();
      const res = await saveGstr3b(period, { payload });
      setSuccess(
        res?.reference_id
          ? `GSTR-3B saved to GST Portal! Reference ID: ${res.reference_id}. Syncing Table 6.1...`
          : 'GSTR-3B saved to GST Portal successfully!'
      );
      if (onSaved) {
        onSaved(res);
      }
      setTimeout(() => {
        onClose();
      }, 650);
    } catch (err) {
      setError(err?.message || 'Unable to save edited GSTR-3B tables to GST portal.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 backdrop-blur-xs p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gstr3b-editor-title"
    >
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-purple-100 text-purple-700 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 id="gstr3b-editor-title" className="text-sm font-bold text-slate-900 truncate">
                Edit &amp; Save GSTR-3B Tables ({formatPeriod(period)})
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                Step 1 of 3 • Review or edit Table 3.1, Table 4, Table 5 &amp; 5.1, then Save (RETSAVE) before Tax Offset
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={handleLoadAutoLiab}
              disabled={loadingAutoLiab || saving || isOffsetOrFiled}
              className="text-xs h-8 hidden sm:inline-flex"
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loadingAutoLiab ? 'animate-spin' : ''}`} />
              <span>{loadingAutoLiab ? 'Loading...' : 'Load Auto-Calc'}</span>
            </Button>
            <button
              type="button"
              onClick={() => !saving && onClose()}
              aria-label="Close modal"
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary KPI Bar + Tabs */}
        <div className="px-4 pt-2.5 border-b border-slate-200 bg-white space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-purple-50/70 border border-purple-200 rounded-lg px-3 py-2">
            <div className="flex flex-wrap items-center gap-4">
              <span>
                Table 3.1 Tax: <strong className="font-mono text-slate-900">{formatCurrency(totalOutwardAndRcmTax)}</strong>
              </span>
              <span>
                Table 4 Net ITC: <strong className="font-mono text-emerald-700">{formatCurrency(totalNetItc)}</strong>
              </span>
              <span>
                Table 5.1 Intr/Fee:{' '}
                <strong className="font-mono text-amber-800">
                  {formatCurrency(
                    nonNeg(form.intr.iamt) +
                    nonNeg(form.intr.camt) +
                    nonNeg(form.intr.samt) +
                    nonNeg(form.intr.csamt) +
                    nonNeg(form.ltfee.camt) +
                    nonNeg(form.ltfee.samt)
                  )}
                </strong>
              </span>
            </div>
            <button
              type="button"
              onClick={handleLoadAutoLiab}
              disabled={loadingAutoLiab || saving || isOffsetOrFiled}
              className="sm:hidden text-[11px] font-semibold text-purple-700 underline"
            >
              {loadingAutoLiab ? 'Loading Auto-Calc...' : 'Load Auto-Calc'}
            </button>
          </div>

          <div className="flex gap-4 overflow-x-auto text-xs font-medium" role="tablist">
            {[
              { id: 't31', label: 'Table 3.1 (Outward & RCM)' },
              { id: 't4', label: 'Table 4 (Eligible ITC)' },
              { id: 't5', label: 'Table 5 & 5.1 (Exempt & Interest)' }
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`pb-2 px-1 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  activeTab === tab.id
                    ? 'border-purple-600 text-purple-700 font-bold'
                    : 'border-transparent text-slate-500 hover:text-slate-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="p-4 overflow-y-auto space-y-3 flex-1">
          {isOffsetOrFiled && (
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center gap-2">
              <Info className="w-4 h-4 text-amber-600 shrink-0" />
              <span>This return is already offset or filed on the GST portal and can only be viewed in read-only mode.</span>
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {success && (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span>{success}</span>
            </div>
          )}

          {activeTab === 't31' && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-3 min-w-[210px]">Nature of Supplies</th>
                      <th className="py-2 px-2 text-right">Taxable Value</th>
                      <th className="py-2 px-2 text-right">IGST</th>
                      <th className="py-2 px-2 text-right">CGST</th>
                      <th className="py-2 px-2 text-right">SGST/UTGST</th>
                      <th className="py-2 px-2 text-right">Cess</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    <tr>
                      <td className="py-2 px-3 font-medium text-slate-800">
                        3.1(a) Outward taxable supplies (other than zero rated, nil &amp; exempted)
                      </td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1a taxable" value={form.sup31a.txval} onChange={(v) => updateSup('sup31a', 'txval', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1a igst" value={form.sup31a.iamt} onChange={(v) => updateSup('sup31a', 'iamt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1a cgst" value={form.sup31a.camt} onChange={(v) => updateSup('sup31a', 'camt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1a sgst" value={form.sup31a.samt} onChange={(v) => updateSup('sup31a', 'samt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1a cess" value={form.sup31a.csamt} onChange={(v) => updateSup('sup31a', 'csamt', v)} /></td>
                    </tr>
                    <tr>
                      <td className="py-2 px-3 font-medium text-slate-800">
                        3.1(b) Outward taxable supplies (zero rated)
                      </td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1b taxable" value={form.sup31b.txval} onChange={(v) => updateSup('sup31b', 'txval', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1b igst" value={form.sup31b.iamt} onChange={(v) => updateSup('sup31b', 'iamt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled label="3.1b cgst" value={0} onChange={() => {}} /></td>
                      <td className="py-2 px-2"><AmountInput disabled label="3.1b sgst" value={0} onChange={() => {}} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1b cess" value={form.sup31b.csamt} onChange={(v) => updateSup('sup31b', 'csamt', v)} /></td>
                    </tr>
                    <tr>
                      <td className="py-2 px-3 font-medium text-slate-800">
                        3.1(c) Other outward supplies (Nil rated, exempted)
                      </td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1c taxable" value={form.sup31c.txval} onChange={(v) => updateSup('sup31c', 'txval', v)} /></td>
                      <td className="py-2 px-2" colSpan={4} />
                    </tr>
                    <tr className="bg-amber-50/40">
                      <td className="py-2 px-3 font-medium text-slate-800">
                        3.1(d) Inward supplies (liable to reverse charge)
                        <span className="block text-[10px] text-amber-700 font-normal">Paid 100% in cash u/s 49(4)</span>
                      </td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1d taxable" value={form.sup31d.txval} onChange={(v) => updateSup('sup31d', 'txval', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1d igst" value={form.sup31d.iamt} onChange={(v) => updateSup('sup31d', 'iamt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1d cgst" value={form.sup31d.camt} onChange={(v) => updateSup('sup31d', 'camt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1d sgst" value={form.sup31d.samt} onChange={(v) => updateSup('sup31d', 'samt', v)} /></td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1d cess" value={form.sup31d.csamt} onChange={(v) => updateSup('sup31d', 'csamt', v)} /></td>
                    </tr>
                    <tr>
                      <td className="py-2 px-3 font-medium text-slate-800">
                        3.1(e) Non-GST outward supplies
                      </td>
                      <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="3.1e taxable" value={form.sup31e.txval} onChange={(v) => updateSup('sup31e', 'txval', v)} /></td>
                      <td className="py-2 px-2" colSpan={4} />
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {activeTab === 't4' && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-3 min-w-[220px]">Details of Eligible ITC (Table 4)</th>
                      <th className="py-2 px-2 text-right">IGST</th>
                      <th className="py-2 px-2 text-right">CGST</th>
                      <th className="py-2 px-2 text-right">SGST/UTGST</th>
                      <th className="py-2 px-2 text-right">Cess</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    <tr className="bg-slate-50/70">
                      <td colSpan={5} className="py-1.5 px-3 font-bold text-slate-700 text-[11px]">
                        4(A) ITC Available (whether in full or part)
                      </td>
                    </tr>
                    {[
                      { ty: 'IMPG', label: '(1) Import of goods', cgstSgstDisabled: true },
                      { ty: 'IMPS', label: '(2) Import of services', cgstSgstDisabled: true },
                      { ty: 'ISRC', label: '(3) Inward supplies liable to reverse charge', cgstSgstDisabled: false },
                      { ty: 'ISD', label: '(4) Inward supplies from ISD', cgstSgstDisabled: false },
                      { ty: 'OTH', label: '(5) All other ITC (GSTR-2B / B2B)', cgstSgstDisabled: false }
                    ].map((row) => (
                      <tr key={`avl-${row.ty}`}>
                        <td className="py-2 px-3 text-slate-800">{row.label}</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`${row.ty} igst`} value={form.itcAvl[row.ty].iamt} onChange={(v) => updateItcRow('itcAvl', row.ty, 'iamt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled || row.cgstSgstDisabled} label={`${row.ty} cgst`} value={form.itcAvl[row.ty].camt} onChange={(v) => updateItcRow('itcAvl', row.ty, 'camt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled || row.cgstSgstDisabled} label={`${row.ty} sgst`} value={form.itcAvl[row.ty].samt} onChange={(v) => updateItcRow('itcAvl', row.ty, 'samt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`${row.ty} cess`} value={form.itcAvl[row.ty].csamt} onChange={(v) => updateItcRow('itcAvl', row.ty, 'csamt', v)} /></td>
                      </tr>
                    ))}

                    <tr className="bg-slate-50/70">
                      <td colSpan={5} className="py-1.5 px-3 font-bold text-slate-700 text-[11px]">
                        4(B) ITC Reversed
                      </td>
                    </tr>
                    {[
                      { ty: 'RUL', label: '(1) As per Rules 38, 42 & 43 and Sec 17(5)' },
                      { ty: 'OTH', label: '(2) Others' }
                    ].map((row) => (
                      <tr key={`rev-${row.ty}`}>
                        <td className="py-2 px-3 text-slate-800">{row.label}</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`rev ${row.ty} igst`} value={form.itcRev[row.ty].iamt} onChange={(v) => updateItcRow('itcRev', row.ty, 'iamt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`rev ${row.ty} cgst`} value={form.itcRev[row.ty].camt} onChange={(v) => updateItcRow('itcRev', row.ty, 'camt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`rev ${row.ty} sgst`} value={form.itcRev[row.ty].samt} onChange={(v) => updateItcRow('itcRev', row.ty, 'samt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`rev ${row.ty} cess`} value={form.itcRev[row.ty].csamt} onChange={(v) => updateItcRow('itcRev', row.ty, 'csamt', v)} /></td>
                      </tr>
                    ))}

                    <tr className="bg-emerald-50/80 font-bold text-emerald-950">
                      <td className="py-2 px-3">4(C) Net ITC Available (4A - 4B)</td>
                      <td className="py-2 px-3 text-right font-mono">{formatCurrency(netItc.iamt)}</td>
                      <td className="py-2 px-3 text-right font-mono">{formatCurrency(netItc.camt)}</td>
                      <td className="py-2 px-3 text-right font-mono">{formatCurrency(netItc.samt)}</td>
                      <td className="py-2 px-3 text-right font-mono">{formatCurrency(netItc.csamt)}</td>
                    </tr>

                    <tr className="bg-slate-50/70">
                      <td colSpan={5} className="py-1.5 px-3 font-bold text-slate-700 text-[11px]">
                        4(D) Other Details (Ineligible / Reclaimed)
                      </td>
                    </tr>
                    {[
                      { ty: 'RUL', label: '(1) ITC reclaimed which was reversed u/T 4(B)(2) earlier' },
                      { ty: 'OTH', label: '(2) Ineligible ITC under Section 16(4) & POS rules' }
                    ].map((row) => (
                      <tr key={`inelg-${row.ty}`}>
                        <td className="py-2 px-3 text-slate-800">{row.label}</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`inelg ${row.ty} igst`} value={form.itcInelg[row.ty].iamt} onChange={(v) => updateItcRow('itcInelg', row.ty, 'iamt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`inelg ${row.ty} cgst`} value={form.itcInelg[row.ty].camt} onChange={(v) => updateItcRow('itcInelg', row.ty, 'camt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`inelg ${row.ty} sgst`} value={form.itcInelg[row.ty].samt} onChange={(v) => updateItcRow('itcInelg', row.ty, 'samt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label={`inelg ${row.ty} cess`} value={form.itcInelg[row.ty].csamt} onChange={(v) => updateItcRow('itcInelg', row.ty, 'csamt', v)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {activeTab === 't5' && (
            <div className="space-y-3">
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-800">
                  Table 5: Values of Exempt, Nil-rated &amp; Non-GST Inward Supplies
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-50/70 text-slate-600 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Nature of Supplies</th>
                        <th className="py-2 px-2 text-right">Inter-State Supplies</th>
                        <th className="py-2 px-2 text-right">Intra-State Supplies</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      <tr>
                        <td className="py-2 px-3 text-slate-800">From a supplier under Composition scheme, Exempt &amp; Nil rated</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5 GST inter" value={form.inward5.GST.inter} onChange={(v) => updateItcRow('inward5', 'GST', 'inter', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5 GST intra" value={form.inward5.GST.intra} onChange={(v) => updateItcRow('inward5', 'GST', 'intra', v)} /></td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-slate-800">Non-GST supply</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5 NONGST inter" value={form.inward5.NONGST.inter} onChange={(v) => updateItcRow('inward5', 'NONGST', 'inter', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5 NONGST intra" value={form.inward5.NONGST.intra} onChange={(v) => updateItcRow('inward5', 'NONGST', 'intra', v)} /></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-800">
                  Table 5.1: Interest &amp; Late Fee for Previous Tax Period
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-50/70 text-slate-600 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Description</th>
                        <th className="py-2 px-2 text-right">IGST</th>
                        <th className="py-2 px-2 text-right">CGST</th>
                        <th className="py-2 px-2 text-right">SGST/UTGST</th>
                        <th className="py-2 px-2 text-right">Cess</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      <tr>
                        <td className="py-2 px-3 text-slate-800">5.1(a) Interest</td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5.1 intr igst" value={form.intr.iamt} onChange={(v) => updateSup('intr', 'iamt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5.1 intr cgst" value={form.intr.camt} onChange={(v) => updateSup('intr', 'camt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5.1 intr sgst" value={form.intr.samt} onChange={(v) => updateSup('intr', 'samt', v)} /></td>
                        <td className="py-2 px-2"><AmountInput disabled={isOffsetOrFiled} label="5.1 intr cess" value={form.intr.csamt} onChange={(v) => updateSup('intr', 'csamt', v)} /></td>
                      </tr>
                      <tr>
                        <td className="py-2 px-3 text-slate-800">
                          5.1(b) Late Fee
                          <span className="block text-[10px] text-slate-500">Auto-computed by GST portal</span>
                        </td>
                        <td className="py-2 px-2"><AmountInput disabled label="5.1 fee igst" value={0} onChange={() => {}} /></td>
                        <td className="py-2 px-2"><AmountInput disabled label="5.1 fee cgst" value={form.ltfee.camt} onChange={() => {}} /></td>
                        <td className="py-2 px-2"><AmountInput disabled label="5.1 fee sgst" value={form.ltfee.samt} onChange={() => {}} /></td>
                        <td className="py-2 px-2"><AmountInput disabled label="5.1 fee cess" value={0} onChange={() => {}} /></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => !saving && onClose()}
            disabled={saving}
            className="text-xs h-9"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={handleSaveToPortal}
            disabled={saving || isOffsetOrFiled}
            className="text-xs h-9 bg-purple-700 hover:bg-purple-800 border-purple-800"
          >
            <Save className={`w-3.5 h-3.5 mr-1.5 ${saving ? 'animate-spin' : ''}`} />
            <span>{saving ? 'Saving to GST Portal...' : 'Save to GST Portal (RETSAVE)'}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

