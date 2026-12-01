import {
  Building2,
  Store,
  ShoppingBag,
  FileEdit,
  Plane,
  Ban,
  Tag,
  Files,
  ShoppingCart,
  Globe
} from 'lucide-react';
import { formatDate } from './format.js';

export const ITEMS_PER_PAGE = 50;

/**
 * 1. Map portal B2B response to UI format
 * @param {Object} liveGstr1Data
 * @returns {Array}
 */
export function mapPortalB2bItems(liveGstr1Data) {
  if (!liveGstr1Data) return [];

  if (Array.isArray(liveGstr1Data.invoices) && liveGstr1Data.invoices.length > 0) {
    return liveGstr1Data.invoices.map((inv, i) => {
      const rawDate = inv.idt || inv.invoiceDate;
      return {
        _id: inv._id || `portal-inv-${i}`,
        invoiceNumber: inv.inum || inv.invoiceNumber || `INV-${i + 1}`,
        customerName: inv.trdnm || inv.cname || inv.customerName || 'Registered Buyer',
        customerGstin: inv.ctin || inv.customerGstin || 'Registered Taxpayer',
        invoiceDate: rawDate,
        dateFormatted: formatDate(rawDate),
        taxableAmount: Number(inv.taxable || inv.taxableAmount || 0),
        igst: Number(inv.igst || 0),
        cgst: Number(inv.cgst || 0),
        sgst: Number(inv.sgst || 0),
        grandTotal: Number(inv.val || inv.grandTotal || (Number(inv.taxable || 0) + Number(inv.igst || 0) + Number(inv.cgst || 0) + Number(inv.sgst || 0))),
        isPortal: true
      };
    });
  }

  if (Array.isArray(liveGstr1Data.b2b) && liveGstr1Data.b2b.length > 0) {
    const items = [];
    liveGstr1Data.b2b.forEach((buyer, bIdx) => {
      const ctin = buyer.ctin || 'Registered Taxpayer';
      const cname = buyer.trdnm || buyer.cname || 'Registered Buyer';
      (buyer.inv || []).forEach((inv, iIdx) => {
        let taxable = 0, igst = 0, cgst = 0, sgst = 0;
        const itms = inv.itms || inv.items || [];
        if (itms.length > 0) {
          itms.forEach((itm) => {
            const d = itm.itm_det || itm;
            taxable += Number(d.txval || 0);
            igst += Number(d.iamt || d.igst || 0);
            cgst += Number(d.camt || d.cgst || 0);
            sgst += Number(d.samt || d.sgst || 0);
          });
        } else {
          taxable = Number(inv.txval || inv.val || 0);
          igst = Number(inv.iamt || inv.igst || 0);
          cgst = Number(inv.camt || inv.cgst || 0);
          sgst = Number(inv.samt || inv.sgst || 0);
        }
        const rawDate = inv.idt || liveGstr1Data.fetchedAt;
        items.push({
          _id: `portal-b2b-${bIdx}-${iIdx}`,
          invoiceNumber: inv.inum || `INV-${items.length + 1}`,
          customerName: cname,
          customerGstin: ctin,
          invoiceDate: rawDate,
          dateFormatted: formatDate(rawDate),
          taxableAmount: taxable,
          igst,
          cgst,
          sgst,
          grandTotal: Number(inv.val || (taxable + igst + cgst + sgst)),
          isPortal: true
        });
      });
    });
    if (items.length > 0) return items;
  }

  return [];
}

/**
 * 2. Sum IGST + CGST + SGST
 * @param {Array} items
 * @returns {number}
 */
export function calculatePortalTax(items = []) {
  if (!Array.isArray(items)) return 0;
  return Number(
    items.reduce(
      (acc, i) => acc + Number(i.igst || 0) + Number(i.cgst || 0) + Number(i.sgst || 0),
      0
    ).toFixed(2)
  );
}

/**
 * 3. Sum taxable amounts
 * @param {Array} items
 * @returns {number}
 */
export function calculatePortalTaxable(items = []) {
  if (!Array.isArray(items)) return 0;
  return Number(
    items.reduce((acc, i) => acc + Number(i.taxableAmount || 0), 0).toFixed(2)
  );
}

/**
 * 4. Async copy with fallback for older browsers
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      return true;
    } catch (fallbackErr) {
      console.error('Copy failed:', fallbackErr);
      return false;
    }
  }
}
export const safeCopyToClipboard = copyToClipboard;

/**
 * 5. Safe blob file download
 * @param {string} content
 * @param {string} filename
 * @param {string} mimeType
 * @returns {boolean}
 */
export function downloadFile(content, filename, mimeType) {
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    return true;
  } catch (err) {
    console.error('Download failed:', err);
    return false;
  }
}
export const safeDownloadFile = downloadFile;

/**
 * 6. Format due date string (11th of next month)
 * @param {string} period MMYYYY
 * @returns {string}
 */
export function getDueDateDisplay(period) {
  if (!period || period.length !== 6) return '11th of next month';
  const month = parseInt(period.slice(0, 2), 10);
  const year = parseInt(period.slice(2), 10);
  const nextDate = new Date(year, month, 11);
  return nextDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Sum tax amounts across rows
 * @param {Array} rows
 * @returns {number}
 */
export function totalTaxForRows(rows = []) {
  return Number(rows.reduce(
    (total, row) => total + Number(row.igst || 0) + Number(row.cgst || 0) + Number(row.sgst || 0) + Number(row.cess || 0),
    0
  ).toFixed(2));
}

/**
 * Build Tally XML representation from prepareData
 * @param {Object} prepareData
 * @returns {string}
 */
export function generateTallyXml(prepareData) {
  const invoices = (prepareData?.payload?.b2b || []).flatMap((p) =>
    (p.inv || []).map((inv) => ({
      ctin: p.ctin,
      inum: inv.inum,
      idt: inv.idt,
      val: inv.val
    }))
  );

  const xmlLines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ENVELOPE>',
    '  <HEADER>',
    '    <TALLYREQUEST>Import Data</TALLYREQUEST>',
    '  </HEADER>',
    '  <BODY>',
    '    <IMPORTDATA>',
    '      <REQUESTDATA>',
    '        <TALLYMESSAGE xmlns:UDF="TallyUDF">'
  ];

  if (invoices.length === 0) {
    xmlLines.push(
      '          <!-- No B2B transactions recorded for this return period -->',
      '          <INFO>No taxable sales records to export.</INFO>'
    );
  } else {
    invoices.forEach((inv) => {
      xmlLines.push(
        '          <VOUCHER VCHTYPE="Sales" ACTION="Create">',
        `            <DATE>${(inv.idt || '').replace(/-/g, '')}</DATE>`,
        `            <VOUCHERNUMBER>${inv.inum}</VOUCHERNUMBER>`,
        `            <PARTYLEDGERNAME>${inv.ctin}</PARTYLEDGERNAME>`,
        `            <PARTYNAME>${inv.ctin}</PARTYNAME>`,
        `            <AMOUNT>-${inv.val}</AMOUNT>`,
        '            <ALLLEDGERENTRIES.LIST>',
        '              <LEDGERNAME>Sales GST Account</LEDGERNAME>',
        '              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>',
        `              <AMOUNT>${inv.val}</AMOUNT>`,
        '            </ALLLEDGERENTRIES.LIST>',
        '          </VOUCHER>'
      );
    });
  }

  xmlLines.push(
    '        </TALLYMESSAGE>',
    '      </REQUESTDATA>',
    '    </IMPORTDATA>',
    '  </BODY>',
    '</ENVELOPE>'
  );

  return xmlLines.join('\n');
}

/**
 * Trigger download of offline JSON
 */
export function downloadOfflineJson(prepareData, authGstin, period) {
  const payload = prepareData?.payload || {};
  const jsonString = JSON.stringify(payload, null, 2);
  return downloadFile(
    jsonString,
    `GSTR1_${authGstin}_${period}_offline.json`,
    'application/json'
  );
}

/**
 * Trigger download of Tally XML
 */
export function downloadTallyXml(prepareData, authGstin, period) {
  const xmlContent = generateTallyXml(prepareData);
  return downloadFile(
    xmlContent,
    `Tally_Sales_${authGstin}_${period}.xml`,
    'application/xml'
  );
}

/**
 * Styling color definitions for the 7 GSTR-1 sections
 */
export const SECTION_COLOR_CONFIG = {
  blue: {
    icon: 'bg-blue-50 text-blue-600 border-blue-100 group-hover:bg-blue-600 group-hover:text-white',
    badge: 'bg-blue-50 text-blue-700 border-blue-200/80',
    border: 'hover:border-blue-400',
    tax: 'text-blue-600'
  },
  indigo: {
    icon: 'bg-indigo-50 text-indigo-600 border-indigo-100 group-hover:bg-indigo-600 group-hover:text-white',
    badge: 'bg-indigo-50 text-indigo-700 border-indigo-200/80',
    border: 'hover:border-indigo-400',
    tax: 'text-indigo-600'
  },
  teal: {
    icon: 'bg-teal-50 text-teal-600 border-teal-100 group-hover:bg-teal-600 group-hover:text-white',
    badge: 'bg-teal-50 text-teal-700 border-teal-200/80',
    border: 'hover:border-teal-400',
    tax: 'text-teal-600'
  },
  amber: {
    icon: 'bg-amber-50 text-amber-600 border-amber-100 group-hover:bg-amber-600 group-hover:text-white',
    badge: 'bg-amber-50 text-amber-700 border-amber-200/80',
    border: 'hover:border-amber-400',
    tax: 'text-amber-600'
  },
  purple: {
    icon: 'bg-purple-50 text-purple-600 border-purple-100 group-hover:bg-purple-600 group-hover:text-white',
    badge: 'bg-purple-50 text-purple-700 border-purple-200/80',
    border: 'hover:border-purple-400',
    tax: 'text-purple-600'
  },
  emerald: {
    icon: 'bg-emerald-50 text-emerald-600 border-emerald-100 group-hover:bg-emerald-600 group-hover:text-white',
    badge: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
    border: 'hover:border-emerald-400',
    tax: 'text-emerald-600'
  },
  rose: {
    icon: 'bg-rose-50 text-rose-600 border-rose-100 group-hover:bg-rose-600 group-hover:text-white',
    badge: 'bg-rose-50 text-rose-700 border-rose-200/80',
    border: 'hover:border-rose-400',
    tax: 'text-rose-600'
  },
  cyan: {
    icon: 'bg-cyan-50 text-cyan-600 border-cyan-100 group-hover:bg-cyan-600 group-hover:text-white',
    badge: 'bg-cyan-50 text-cyan-700 border-cyan-200/80',
    border: 'hover:border-cyan-400',
    tax: 'text-cyan-600'
  },
  violet: {
    icon: 'bg-violet-50 text-violet-600 border-violet-100 group-hover:bg-violet-600 group-hover:text-white',
    badge: 'bg-violet-50 text-violet-700 border-violet-200/80',
    border: 'hover:border-violet-400',
    tax: 'text-violet-600'
  },
  sky: {
    icon: 'bg-sky-50 text-sky-600 border-sky-100 group-hover:bg-sky-600 group-hover:text-white',
    badge: 'bg-sky-50 text-sky-700 border-sky-200/80',
    border: 'hover:border-sky-400',
    tax: 'text-sky-600'
  }
};

/**
 * Builds the array of section cards from return data
 */
export function buildSectionCards({
  isPortalGstr1Active,
  portalB2bItems = [],
  portalB2clItems = [],
  portalB2csItems = [],
  portalCdnrItems = [],
  portalExpItems = [],
  portalNilItems = [],
  portalSupecoItems = [],
  portalEcomItems = [],
  portalHsnItems = [],
  portalDocItems = [],
  portalAllInvoices = [],
  portalB2clTaxable = 0,
  portalB2clTax = 0,
  portalB2csTaxable = 0,
  portalB2csTax = 0,
  portalCdnrTaxable = 0,
  portalCdnrTax = 0,
  portalExpTaxable = 0,
  portalExpTax = 0,
  portalNilAmount = 0,
  portalSupecoTaxable = 0,
  portalSupecoTax = 0,
  portalEcomTaxable = 0,
  portalEcomTax = 0,
  portalHsnTaxable = 0,
  portalHsnTax = 0,
  summary = {},
  sectionDetails = {},
  prepareData = null,
  g1Taxable = 0,
  g1TotalTax = 0
}) {
  const sections = summary.sections || {};
  const b2clThreshold = Number(summary?.b2clThreshold || 100000);
  const b2clThresholdLabel = b2clThreshold === 100000
    ? '₹1 Lakh'
    : `₹${Number((b2clThreshold / 100000).toFixed(2))} Lakhs`;
  const payloadHsn = prepareData?.payload?.hsn || {};
  const rawLocalHsnRows =
    payloadHsn.hsn_b2b || payloadHsn.hsn_b2c
      ? [...(payloadHsn.hsn_b2b || []), ...(payloadHsn.hsn_b2c || [])]
      : (Array.isArray(payloadHsn.data) && payloadHsn.data.length > 0
          ? payloadHsn.data
          : (Array.isArray(sectionDetails.hsn) ? sectionDetails.hsn : []));
  const localHsnItems = rawLocalHsnRows.map((h, idx) => ({
    _id: `hsn-${h.num || idx + 1}-${h.hsn_sc || idx}`,
    invoiceNumber: h.hsn_sc || 'HSN',
    customerName: h.desc || 'General Goods/Services',
    customerGstin: `Qty: ${Number(h.qty || 0)} ${h.uqc || 'NOS'}`,
    taxableAmount: Number(h.txval ?? h.val ?? 0),
    igst: Number(h.iamt || 0),
    cgst: Number(h.camt || 0),
    sgst: Number(h.samt || 0),
    grandTotal:
      Number(h.txval ?? h.val ?? 0) +
      Number(h.iamt || 0) +
      Number(h.camt || 0) +
      Number(h.samt || 0) +
      Number(h.csamt || 0),
    isHsnRow: true
  }));
  const sumLocalItems = (items) => {
    const active = (items || []).filter((i) => !i.isExcluded);
    const taxable = active.reduce((s, i) => s + Number(i.taxableAmount || 0), 0);
    const tax = active.reduce((s, i) => s + Number(i.igst || 0) + Number(i.cgst || 0) + Number(i.sgst || 0), 0);
    return { taxable, tax };
  };

  return [
    {
      key: 'b2b',
      tableCode: 'Table 4',
      title: 'B2B Invoices',
      subtitle: isPortalGstr1Active
        ? 'Filed B2B supplies retrieved from GST portal'
        : 'Taxable supplies to registered persons',
      icon: Building2,
      count: isPortalGstr1Active
        ? portalB2bItems.length
        : (sections.b2bCount ?? sectionDetails.b2b?.length ?? 0),
      included: isPortalGstr1Active
        ? portalB2bItems.length
        : (sections.b2bIncluded ?? sectionDetails.b2b?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? (calculatePortalTaxable(portalB2bItems) || g1Taxable)
        : (sections.b2bTaxable ?? sumLocalItems(sectionDetails.b2b).taxable),
      tax: isPortalGstr1Active
        ? (calculatePortalTax(portalB2bItems) || g1TotalTax)
        : (sections.b2bTax ?? sumLocalItems(sectionDetails.b2b).tax),
      items: isPortalGstr1Active ? portalB2bItems : (sectionDetails.b2b || []),
      color: 'blue'
    },
    {
      key: 'b2cl',
      tableCode: 'Table 5',
      title: 'B2C (Large)',
      subtitle: isPortalGstr1Active
        ? `Inter-state consumer supplies > ${b2clThresholdLabel} (Portal)`
        : `Inter-state supplies to consumers > ${b2clThresholdLabel}`,
      icon: Store,
      count: isPortalGstr1Active
        ? portalB2clItems.length
        : (sections.b2clCount ?? sectionDetails.b2cl?.length ?? 0),
      included: isPortalGstr1Active
        ? portalB2clItems.length
        : (sections.b2clIncluded ?? sectionDetails.b2cl?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalB2clTaxable
        : (sections.b2clTaxable ?? sumLocalItems(sectionDetails.b2cl).taxable),
      tax: isPortalGstr1Active
        ? portalB2clTax
        : (sections.b2clTax ?? sumLocalItems(sectionDetails.b2cl).tax),
      items: isPortalGstr1Active ? portalB2clItems : (sectionDetails.b2cl || []),
      color: 'indigo'
    },
    {
      key: 'b2cs',
      tableCode: 'Table 7',
      title: 'B2C (Small)',
      subtitle: isPortalGstr1Active
        ? 'Intra-state & small retail supplies (Portal)'
        : 'Intra-state & small consumer supplies',
      icon: ShoppingBag,
      count: isPortalGstr1Active
        ? portalB2csItems.length
        : (sections.b2csCount ?? sectionDetails.b2cs?.length ?? 0),
      included: isPortalGstr1Active
        ? portalB2csItems.length
        : (sections.b2csIncluded ?? sectionDetails.b2cs?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalB2csTaxable
        : (sections.b2csTaxable ?? sumLocalItems(sectionDetails.b2cs).taxable),
      tax: isPortalGstr1Active
        ? portalB2csTax
        : (sections.b2csTax ?? sumLocalItems(sectionDetails.b2cs).tax),
      items: isPortalGstr1Active ? portalB2csItems : (sectionDetails.b2cs || []),
      color: 'teal'
    },
    {
      key: 'cdnr',
      tableCode: 'Table 9B',
      title: 'Credit / Debit Notes',
      subtitle: isPortalGstr1Active
        ? 'Registered buyer adjustments (Portal)'
        : 'Registered buyer credit/debit adjustments',
      icon: FileEdit,
      count: isPortalGstr1Active
        ? portalCdnrItems.length
        : (sections.cdnrCount ?? sectionDetails.cdnr?.length ?? 0),
      included: isPortalGstr1Active
        ? portalCdnrItems.length
        : (sectionDetails.cdnr?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalCdnrTaxable
        : (sections.cdnrTaxable ?? sumLocalItems(sectionDetails.cdnr).taxable),
      tax: isPortalGstr1Active
        ? portalCdnrTax
        : (sections.cdnrTax ?? sumLocalItems(sectionDetails.cdnr).tax),
      items: isPortalGstr1Active ? portalCdnrItems : (sectionDetails.cdnr || []),
      color: 'amber'
    },
    {
      key: 'exp',
      tableCode: 'Table 6A',
      title: 'Exports (EXP)',
      subtitle: isPortalGstr1Active
        ? 'Zero-rated export supplies (Portal)'
        : 'Zero-rated export supplies with/without duty',
      icon: Plane,
      count: isPortalGstr1Active
        ? portalExpItems.length
        : (sections.expCount ?? sectionDetails.exp?.length ?? 0),
      included: isPortalGstr1Active
        ? portalExpItems.length
        : (sections.expIncluded ?? sectionDetails.exp?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalExpTaxable
        : (sections.expTaxable ?? sumLocalItems(sectionDetails.exp).taxable),
      tax: isPortalGstr1Active
        ? portalExpTax
        : (sections.expTax ?? sumLocalItems(sectionDetails.exp).tax),
      items: isPortalGstr1Active ? portalExpItems : (sectionDetails.exp || []),
      color: 'purple'
    },
    {
      key: 'nil',
      tableCode: 'Table 8',
      title: 'Nil / Exempt / Non-GST',
      subtitle: isPortalGstr1Active
        ? 'Nil-rated, exempted & non-GST outward supplies (Portal)'
        : 'Nil-rated, exempted & non-GST outward supplies',
      icon: Ban,
      count: isPortalGstr1Active
        ? portalNilItems.length
        : (sections.nilCount ?? sectionDetails.nil?.length ?? 0),
      included: isPortalGstr1Active
        ? portalNilItems.length
        : (sections.nilIncluded ?? sectionDetails.nil?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalNilAmount
        : (sections.nilTaxable ?? sumLocalItems(sectionDetails.nil).taxable),
      tax: 0,
      nilBreakdown: {
        nil: isPortalGstr1Active
          ? portalNilItems.reduce((s, i) => s + Number(i.nilAmount || 0), 0)
          : Number(
              sections.nilAmount ??
              (sectionDetails.nil || []).filter((i) => !i.isExcluded).reduce((s, i) => s + Number(i.nilAmount || 0), 0)
            ),
        exempt: isPortalGstr1Active
          ? portalNilItems.reduce((s, i) => s + Number(i.exptAmount || 0), 0)
          : Number(
              sections.exptAmount ??
              (sectionDetails.nil || []).filter((i) => !i.isExcluded).reduce((s, i) => s + Number(i.exptAmount || 0), 0)
            ),
        nonGst: isPortalGstr1Active
          ? portalNilItems.reduce((s, i) => s + Number(i.ngsupAmount || 0), 0)
          : Number(
              sections.ngsupAmount ??
              (sectionDetails.nil || []).filter((i) => !i.isExcluded).reduce((s, i) => s + Number(i.ngsupAmount || 0), 0)
            )
      },
      items: isPortalGstr1Active ? portalNilItems : (sectionDetails.nil || []),
      color: 'cyan'
    },
    {
      key: 'hsn',
      tableCode: 'Table 12',
      title: 'HSN Summary',
      subtitle: isPortalGstr1Active
        ? 'HSN/SAC summary of supplies (Portal)'
        : 'HSN/SAC summary of outward supplies',
      icon: Tag,
      count: isPortalGstr1Active
        ? (portalHsnItems.length || (g1Taxable > 0 ? 1 : 0))
        : (sections.hsnCount ?? localHsnItems.length),
      included: isPortalGstr1Active
        ? (portalHsnItems.length || (g1Taxable > 0 ? 1 : 0))
        : (sections.hsnCount ?? localHsnItems.length),
      taxable: isPortalGstr1Active
        ? (portalHsnTaxable || calculatePortalTaxable(portalHsnItems) || g1Taxable)
        : (summary.totalTaxable ?? 0),
      tax: isPortalGstr1Active
        ? (portalHsnTax || calculatePortalTax(portalHsnItems) || g1TotalTax)
        : (summary.totalTax ?? 0),
      items: isPortalGstr1Active
        ? portalHsnItems
        : localHsnItems,
      color: 'emerald'
    },
    {
      key: 'docIssue',
      tableCode: 'Table 13',
      title: 'Documents Issued',
      subtitle: isPortalGstr1Active
        ? 'Invoice series range filed on portal'
        : 'Serial numbering of invoices & notes',
      icon: Files,
      count: isPortalGstr1Active
        ? (portalAllInvoices.length || portalB2bItems.length)
        : (sectionDetails.docIssueList?.length ?? sections.docRange?.totalCount ?? summary.totalInvoices ?? 0),
      included: isPortalGstr1Active
        ? (portalAllInvoices.length || portalB2bItems.length)
        : (sectionDetails.docIssueList?.filter((i) => !i.isExcluded)?.length ?? sections.docRange?.net_issue ?? summary.totalInvoices ?? 0),
      taxable: isPortalGstr1Active
        ? calculatePortalTaxable(portalAllInvoices)
        : (summary.totalTaxable ?? 0),
      tax: isPortalGstr1Active
        ? calculatePortalTax(portalAllInvoices)
        : (summary.totalTax ?? 0),
      items: isPortalGstr1Active
        ? (portalAllInvoices.length > 0 ? portalAllInvoices : portalDocItems)
        : (sectionDetails.docIssueList && sectionDetails.docIssueList.length > 0
            ? sectionDetails.docIssueList
            : [
                ...(sectionDetails.b2b || []),
                ...(sectionDetails.b2cl || []),
                ...(sectionDetails.b2cs || []),
                ...(sectionDetails.exp || []),
                ...(sectionDetails.cdnr || [])
              ]),
      docRange: isPortalGstr1Active
        ? {
            from: portalB2bItems[0]?.invoiceNumber || 'INV-001',
            to: portalB2bItems[portalB2bItems.length - 1]?.invoiceNumber || 'INV-001',
            totnum: portalAllInvoices.length || portalB2bItems.length,
            canc: 0,
            net_issue: portalAllInvoices.length || portalB2bItems.length
          }
        : (sections.docRange || sectionDetails.docIssue || null),
      color: 'rose'
    },
    {
      key: 'supeco',
      tableCode: 'Table 14',
      title: 'Supplies via E-Com',
      subtitle: isPortalGstr1Active
        ? '14(a) TCS Sec 52 & 14(b) u/s 9(5) filed on portal'
        : 'Outward supplies made through e-commerce operators',
      icon: ShoppingCart,
      count: isPortalGstr1Active
        ? portalSupecoItems.length
        : (sections.supecoCount ?? sectionDetails.supeco?.length ?? 0),
      included: isPortalGstr1Active
        ? portalSupecoItems.length
        : (sections.supecoIncluded ?? sectionDetails.supeco?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalSupecoTaxable
        : (sections.supecoTaxable ?? sumLocalItems(sectionDetails.supeco).taxable),
      tax: isPortalGstr1Active
        ? portalSupecoTax
        : (sections.supecoTax ?? sumLocalItems(sectionDetails.supeco).tax),
      items: isPortalGstr1Active ? portalSupecoItems : (sectionDetails.supeco || []),
      color: 'violet'
    },
    {
      key: 'ecom',
      tableCode: 'Table 15',
      title: 'E-Com Supplies u/s 9(5)',
      subtitle: isPortalGstr1Active
        ? 'E-commerce supplies taxed u/s 9(5) on portal'
        : 'Supplies liable to tax u/s 9(5) by e-commerce operator',
      icon: Globe,
      count: isPortalGstr1Active
        ? portalEcomItems.length
        : (sections.ecomCount ?? sectionDetails.ecom?.length ?? 0),
      included: isPortalGstr1Active
        ? portalEcomItems.length
        : (sections.ecomIncluded ?? sectionDetails.ecom?.filter((i) => !i.isExcluded).length ?? 0),
      taxable: isPortalGstr1Active
        ? portalEcomTaxable
        : (sections.ecomTaxable ?? sumLocalItems(sectionDetails.ecom).taxable),
      tax: isPortalGstr1Active
        ? portalEcomTax
        : (sections.ecomTax ?? sumLocalItems(sectionDetails.ecom).tax),
      items: isPortalGstr1Active ? portalEcomItems : (sectionDetails.ecom || []),
      color: 'sky'
    }
  ];
}

function roundCurrency(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function sumGstr3bTaxHeads(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { igst: 0, cgst: 0, sgst: 0, cess: 0, taxable: 0, totalTax: 0 };
  }

  let igst = 0;
  let cgst = 0;
  let sgst = 0;
  let cess = 0;
  let taxable = 0;

  for (const row of rows) {
    igst += Number(row?.iamt ?? row?.igst ?? 0) || 0;
    cgst += Number(row?.camt ?? row?.cgst ?? 0) || 0;
    sgst += Number(row?.samt ?? row?.sgst ?? 0) || 0;
    cess += Number(row?.csamt ?? row?.cess ?? 0) || 0;
    taxable += Number(row?.txval ?? row?.taxable ?? 0) || 0;
  }

  igst = roundCurrency(igst);
  cgst = roundCurrency(cgst);
  sgst = roundCurrency(sgst);
  cess = roundCurrency(cess);
  taxable = roundCurrency(taxable);

  return {
    igst,
    cgst,
    sgst,
    cess,
    taxable,
    totalTax: roundCurrency(igst + cgst + sgst + cess)
  };
}

/**
 * Unwrap GST portal PMT-02 ITC and PMT-05 Electronic Cash Ledger balances
 * across all TaxPro/GSTN envelope shapes (`cur_bal.*`, `data.cur_bal.*`, top-level).
 */
export function extractLedgerBalances(cashLedger) {
  const itcBalObj =
    cashLedger?.cur_bal?.itc_bal ||
    cashLedger?.itc_bal ||
    cashLedger?.data?.cur_bal?.itc_bal ||
    cashLedger?.data?.itc_bal ||
    cashLedger?.data ||
    cashLedger ||
    null;

  const cashBalObj =
    cashLedger?.cur_bal?.cash_bal ||
    cashLedger?.cash_bal ||
    cashLedger?.data?.cur_bal?.cash_bal ||
    cashLedger?.data?.cash_bal ||
    cashLedger?.data ||
    cashLedger ||
    null;

  const openingCgstItc = Number(itcBalObj?.cgst_bal ?? itcBalObj?.cgst ?? 0) || 0;
  const openingSgstItc = Number(itcBalObj?.sgst_bal ?? itcBalObj?.sgst ?? 0) || 0;
  const openingIgstItc = Number(itcBalObj?.igst_bal ?? itcBalObj?.igst ?? 0) || 0;
  const openingCessItc = Number(itcBalObj?.cess_bal ?? itcBalObj?.cess ?? 0) || 0;
  const totalOpeningItc = roundCurrency(
    openingCgstItc + openingSgstItc + openingIgstItc + openingCessItc
  );

  const cgstCashBal = Number(cashBalObj?.cgst?.tx ?? (typeof cashBalObj?.cgst === 'number' ? cashBalObj.cgst : 0)) || 0;
  const sgstCashBal = Number(cashBalObj?.sgst?.tx ?? (typeof cashBalObj?.sgst === 'number' ? cashBalObj.sgst : 0)) || 0;
  const igstCashBal = Number(cashBalObj?.igst?.tx ?? (typeof cashBalObj?.igst === 'number' ? cashBalObj.igst : 0)) || 0;
  const cessCashBal = Number(cashBalObj?.cess?.tx ?? (typeof cashBalObj?.cess === 'number' ? cashBalObj.cess : 0)) || 0;

  const cgstIntrBal = Number(cashBalObj?.cgst?.intr ?? cashBalObj?.cgst?.int ?? 0) || 0;
  const sgstIntrBal = Number(cashBalObj?.sgst?.intr ?? cashBalObj?.sgst?.int ?? 0) || 0;
  const igstIntrBal = Number(cashBalObj?.igst?.intr ?? cashBalObj?.igst?.int ?? 0) || 0;
  const cessIntrBal = Number(cashBalObj?.cess?.intr ?? cashBalObj?.cess?.int ?? 0) || 0;
  const cgstFeeBal = Number(cashBalObj?.cgst?.fee ?? 0) || 0;
  const sgstFeeBal = Number(cashBalObj?.sgst?.fee ?? 0) || 0;
  const totalCashBal = roundCurrency(cgstCashBal + sgstCashBal + igstCashBal + cessCashBal);

  return {
    openingCgstItc,
    openingSgstItc,
    openingIgstItc,
    openingCessItc,
    totalOpeningItc,
    cgstCashBal,
    sgstCashBal,
    igstCashBal,
    cessCashBal,
    cgstIntrBal,
    sgstIntrBal,
    igstIntrBal,
    cessIntrBal,
    cgstFeeBal,
    sgstFeeBal,
    totalCashBal
  };
}

/**
 * Compute full CGST Rule 88A ITC cross-utilization (including CGST/SGST surplus -> IGST),
 * Cess-only ITC utilization, Section 49(4) 100%-cash RCM liability, and Electronic Cash Ledger shortage preview,
 * matching Backend `gstr3b.service.js`.
 */
export function computeGstr3bOffsetPreview({
  igstLiability = 0,
  cgstLiability = 0,
  sgstLiability = 0,
  cessLiability = 0,
  rcmIgstLiability = 0,
  rcmCgstLiability = 0,
  rcmSgstLiability = 0,
  rcmCessLiability = 0,
  igstTable4Itc = 0,
  cgstTable4Itc = 0,
  sgstTable4Itc = 0,
  cessTable4Itc = 0,
  cashLedger = null
}) {
  const balances = extractLedgerBalances(cashLedger);

  const cgstItcBal = roundCurrency(balances.openingCgstItc + Number(cgstTable4Itc || 0));
  const sgstItcBal = roundCurrency(balances.openingSgstItc + Number(sgstTable4Itc || 0));
  const igstItcBal = roundCurrency(balances.openingIgstItc + Number(igstTable4Itc || 0));
  const cessItcBal = roundCurrency(balances.openingCessItc + Number(cessTable4Itc || 0));
  const totalItcBal = roundCurrency(cgstItcBal + sgstItcBal + igstItcBal + cessItcBal);

  let balLiabIgst = Math.max(0, Number(igstLiability || 0));
  let balLiabCgst = Math.max(0, Number(cgstLiability || 0));
  let balLiabSgst = Math.max(0, Number(sgstLiability || 0));
  let balLiabCess = Math.max(0, Number(cessLiability || 0));

  let remItcIgst = igstItcBal;
  let remItcCgst = cgstItcBal;
  let remItcSgst = sgstItcBal;
  let remItcCess = cessItcBal;

  // Step 1: IGST ITC -> IGST liability
  const igstUsedForIgst = roundCurrency(Math.min(balLiabIgst, remItcIgst));
  balLiabIgst = roundCurrency(balLiabIgst - igstUsedForIgst);
  remItcIgst = roundCurrency(remItcIgst - igstUsedForIgst);

  // Step 2: Remaining IGST ITC -> CGST/SGST shortfall beyond own ITC, then any remaining CGST/SGST liability (Rule 88A)
  let igstUsedForCgst = 0;
  let igstUsedForSgst = 0;
  if (remItcIgst > 0) {
    const cgstDeficit = Math.max(0, roundCurrency(balLiabCgst - remItcCgst));
    const allocCgstDeficit = roundCurrency(Math.min(cgstDeficit, remItcIgst));
    balLiabCgst = roundCurrency(balLiabCgst - allocCgstDeficit);
    remItcIgst = roundCurrency(remItcIgst - allocCgstDeficit);
    igstUsedForCgst = roundCurrency(igstUsedForCgst + allocCgstDeficit);

    const sgstDeficit = Math.max(0, roundCurrency(balLiabSgst - remItcSgst));
    const allocSgstDeficit = roundCurrency(Math.min(sgstDeficit, remItcIgst));
    balLiabSgst = roundCurrency(balLiabSgst - allocSgstDeficit);
    remItcIgst = roundCurrency(remItcIgst - allocSgstDeficit);
    igstUsedForSgst = roundCurrency(igstUsedForSgst + allocSgstDeficit);

    if (remItcIgst > 0 && balLiabCgst > 0) {
      const alloc = roundCurrency(Math.min(balLiabCgst, remItcIgst));
      balLiabCgst = roundCurrency(balLiabCgst - alloc);
      remItcIgst = roundCurrency(remItcIgst - alloc);
      igstUsedForCgst = roundCurrency(igstUsedForCgst + alloc);
    }
    if (remItcIgst > 0 && balLiabSgst > 0) {
      const alloc = roundCurrency(Math.min(balLiabSgst, remItcIgst));
      balLiabSgst = roundCurrency(balLiabSgst - alloc);
      remItcIgst = roundCurrency(remItcIgst - alloc);
      igstUsedForSgst = roundCurrency(igstUsedForSgst + alloc);
    }
  }

  // Step 3: Own CGST ITC -> remaining CGST liability; SGST ITC -> remaining SGST liability; Cess ITC -> Cess liability only
  const cgstUsedForCgst = roundCurrency(Math.min(balLiabCgst, remItcCgst));
  balLiabCgst = roundCurrency(balLiabCgst - cgstUsedForCgst);
  remItcCgst = roundCurrency(remItcCgst - cgstUsedForCgst);

  const sgstUsedForSgst = roundCurrency(Math.min(balLiabSgst, remItcSgst));
  balLiabSgst = roundCurrency(balLiabSgst - sgstUsedForSgst);
  remItcSgst = roundCurrency(remItcSgst - sgstUsedForSgst);

  const cessUsedForCess = roundCurrency(Math.min(balLiabCess, remItcCess));
  balLiabCess = roundCurrency(balLiabCess - cessUsedForCess);
  remItcCess = roundCurrency(remItcCess - cessUsedForCess);

  // Step 4: Remaining CGST/SGST ITC -> remaining IGST liability (equal split first, then extra CGST, then extra SGST)
  let cgstUsedForIgst = 0;
  let sgstUsedForIgst = 0;
  if (balLiabIgst > 0) {
    const halfLiab = Math.floor(Math.round(balLiabIgst * 100) / 2) / 100;
    const equalPortion = roundCurrency(Math.min(halfLiab, remItcCgst, remItcSgst));
    if (equalPortion > 0) {
      balLiabIgst = roundCurrency(balLiabIgst - equalPortion * 2);
      remItcCgst = roundCurrency(remItcCgst - equalPortion);
      remItcSgst = roundCurrency(remItcSgst - equalPortion);
      cgstUsedForIgst = roundCurrency(cgstUsedForIgst + equalPortion);
      sgstUsedForIgst = roundCurrency(sgstUsedForIgst + equalPortion);
    }
    if (balLiabIgst > 0 && remItcCgst > 0) {
      const extraCgst = roundCurrency(Math.min(balLiabIgst, remItcCgst));
      balLiabIgst = roundCurrency(balLiabIgst - extraCgst);
      remItcCgst = roundCurrency(remItcCgst - extraCgst);
      cgstUsedForIgst = roundCurrency(cgstUsedForIgst + extraCgst);
    }
    if (balLiabIgst > 0 && remItcSgst > 0) {
      const extraSgst = roundCurrency(Math.min(balLiabIgst, remItcSgst));
      balLiabIgst = roundCurrency(balLiabIgst - extraSgst);
      remItcSgst = roundCurrency(remItcSgst - extraSgst);
      sgstUsedForIgst = roundCurrency(sgstUsedForIgst + extraSgst);
    }
  }

  // Step 5: RCM (Table 3.1(d)) must be paid 100% in Cash under Section 49(4) — ITC cannot offset RCM
  const rcmCgst = Math.max(0, roundCurrency(rcmCgstLiability));
  const rcmSgst = Math.max(0, roundCurrency(rcmSgstLiability));
  const rcmIgst = Math.max(0, roundCurrency(rcmIgstLiability));
  const rcmCess = Math.max(0, roundCurrency(rcmCessLiability));
  const totalRcmLiability = roundCurrency(rcmCgst + rcmSgst + rcmIgst + rcmCess);

  const totalCgstLiability = roundCurrency(Math.max(0, Number(cgstLiability || 0)) + rcmCgst);
  const totalSgstLiability = roundCurrency(Math.max(0, Number(sgstLiability || 0)) + rcmSgst);
  const totalIgstLiability = roundCurrency(Math.max(0, Number(igstLiability || 0)) + rcmIgst);
  const totalCessLiability = roundCurrency(Math.max(0, Number(cessLiability || 0)) + rcmCess);
  const totalLiability = roundCurrency(
    totalCgstLiability + totalSgstLiability + totalIgstLiability + totalCessLiability
  );

  const cgstPaidViaItc = roundCurrency(cgstUsedForCgst + igstUsedForCgst);
  const sgstPaidViaItc = roundCurrency(sgstUsedForSgst + igstUsedForSgst);
  const igstPaidViaItc = roundCurrency(igstUsedForIgst + cgstUsedForIgst + sgstUsedForIgst);
  const cessPaidViaItc = roundCurrency(cessUsedForCess);
  const totalPaidViaItc = roundCurrency(cgstPaidViaItc + sgstPaidViaItc + igstPaidViaItc + cessPaidViaItc);

  const netCgstNeeded = roundCurrency(balLiabCgst + rcmCgst);
  const netSgstNeeded = roundCurrency(balLiabSgst + rcmSgst);
  const netIgstNeeded = roundCurrency(balLiabIgst + rcmIgst);
  const netCessNeeded = roundCurrency(balLiabCess + rcmCess);
  const totalNetCashNeeded = roundCurrency(netCgstNeeded + netSgstNeeded + netIgstNeeded + netCessNeeded);

  const cgstShortage = roundCurrency(Math.max(0, netCgstNeeded - balances.cgstCashBal));
  const sgstShortage = roundCurrency(Math.max(0, netSgstNeeded - balances.sgstCashBal));
  const igstShortage = roundCurrency(Math.max(0, netIgstNeeded - balances.igstCashBal));
  const cessShortage = roundCurrency(Math.max(0, netCessNeeded - balances.cessCashBal));
  const totalShortage = roundCurrency(cgstShortage + sgstShortage + igstShortage + cessShortage);

  const surplusCgst = roundCurrency(remItcCgst);
  const surplusSgst = roundCurrency(remItcSgst);
  const surplusIgst = roundCurrency(remItcIgst);
  const surplusCess = roundCurrency(remItcCess);
  const totalSurplusItc = roundCurrency(surplusCgst + surplusSgst + surplusIgst + surplusCess);

  return {
    ...balances,
    cgstItcBal,
    sgstItcBal,
    igstItcBal,
    cessItcBal,
    totalItcBal,
    totalRcmLiability,
    totalCgstLiability,
    totalSgstLiability,
    totalIgstLiability,
    totalCessLiability,
    totalLiability,
    igstUsedForIgst,
    igstUsedForCgst,
    igstUsedForSgst,
    cgstUsedForIgst,
    sgstUsedForIgst,
    cgstPaidViaItc,
    sgstPaidViaItc,
    igstPaidViaItc,
    cessPaidViaItc,
    totalPaidViaItc,
    netCgstNeeded,
    netSgstNeeded,
    netIgstNeeded,
    netCessNeeded,
    totalNetCashNeeded,
    cgstShortage,
    sgstShortage,
    igstShortage,
    cessShortage,
    totalShortage,
    surplusCgst,
    surplusSgst,
    surplusIgst,
    surplusCess,
    totalSurplusItc
  };
}
