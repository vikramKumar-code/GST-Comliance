/**
 * CA Officer Notices & Statutory Compliance Constants + Helpers
 */

export const GST_PORTAL_LOGIN_URL = 'https://services.gst.gov.in/services/login';

export const DEPT_FORM_TYPE_OPTIONS = [
  { value: 'ASMT-10', label: 'ASMT-10 (Return Scrutiny Notice)' },
  { value: 'DRC-01', label: 'DRC-01 (Show Cause Notice)' },
  { value: 'DRC-01A', label: 'DRC-01A (Pre-SCN Intimation)' },
  { value: 'DRC-01B', label: 'DRC-01B (Rule 88C GSTR-1 vs 3B)' },
  { value: 'DRC-01C', label: 'DRC-01C (Rule 88D GSTR-3B vs 2B)' },
  { value: 'SCN', label: 'Show Cause Notice (SCN)' },
  { value: 'REG-03', label: 'REG-03 (Registration Query)' },
  { value: 'ADT-01', label: 'ADT-01 (Audit Notice)' },
  { value: 'ORDER', label: 'Adjudication / Demand Order' },
  { value: 'OTHERS', label: 'Other Notice / Order' },
];

export const DEPT_STATUS_OPTIONS = [
  { value: 'OPEN', label: 'Open' },
  { value: 'IN_PROGRESS', label: 'In Progress' },
  { value: 'REPLIED', label: 'Replied (ASMT-11 / DRC-06)' },
  { value: 'PAID_DRC03', label: 'Paid via DRC-03' },
  { value: 'CLOSED', label: 'Closed / Dropped' },
];

export function buildStatutoryReplyTemplate(notice, riskSummary = {}) {
  const formMap = {
    'ASMT-10': 'FORM GST ASMT-11 (Reply to Scrutiny Notice u/s 61)',
    'DRC-01A': 'PART B of FORM GST DRC-01A (Submissions u/r 142(1A))',
    'DRC-01': 'FORM GST DRC-06 (Reply to Show Cause Notice u/r 142(4))',
    'DRC-01B': 'PART B of FORM GST DRC-01B (Reply u/r 88C)',
    'DRC-01C': 'PART B of FORM GST DRC-01C (Reply u/r 88D)',
  };

  const replyHeading = formMap[notice?.formType] || 'Statutory Reply Submission';
  const refNo = notice?.noticeNumber || '[Notice Reference No]';
  const period = notice?.period || notice?.fy || '[Tax Period]';
  const section = notice?.section ? ` (${notice.section})` : '';

  const lines = [
    `Subject: ${replyHeading} against ${notice?.formType || 'Notice'} Ref No. ${refNo}${section} for Period ${period}`,
    '',
    'Respected Sir / Madam,',
    '',
    `With reference to the above-mentioned ${notice?.formType || 'notice'} bearing Reference No. ${refNo}${notice?.arn ? ` (ARN: ${notice.arn})` : ''}, we respectfully submit our explanation and reconciliation details as under:`,
    '',
  ];

  if (notice?.formType === 'DRC-01B' || notice?.formType === 'ASMT-10') {
    lines.push(
      `1. Outward Tax Liability Reconciliation: GSTR-1 Outward Tax is Rs. ${Number(riskSummary.gstr1Tax || 0).toFixed(2)} and GSTR-3B Declared Tax is Rs. ${Number(riskSummary.gstr3bTax || 0).toFixed(2)}.`,
      '2. Timing/reporting differences (credit notes, B2B/B2CS adjustments, or subsequent-period amendments) are reconciled in the attached working sheet.',
      ''
    );
  }

  if (notice?.formType === 'DRC-01C' || notice?.formType === 'ASMT-10') {
    lines.push(
      `1. ITC Reconciliation: GSTR-2B Available ITC is Rs. ${Number(riskSummary.gstr2bItc || 0).toFixed(2)} vs GSTR-3B Claimed ITC of Rs. ${Number(riskSummary.gstr3bItc || 0).toFixed(2)}.`,
      '2. All claimed ITC satisfies Section 16 conditions with valid tax invoices, receipt of goods/services, and supplier payment.',
      ''
    );
  }

  lines.push(
    'Prayer: Kindly accept the above explanation and drop further proceedings in the interest of natural justice.',
    '',
    'Thanking you,',
    'Authorized Signatory / Chartered Accountant'
  );

  return lines.join('\n');
}

export const MAX_PDF_BYTES = 2 * 1024 * 1024; // 2 MB

export function readPdfAsBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('No file selected.'));
      return;
    }
    if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      reject(new Error('Only PDF files are allowed.'));
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      reject(new Error('PDF size must be 2 MB or smaller.'));
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve({
        ct: file.type || 'application/pdf',
        data: base64,
        doc_nam: file.name.slice(0, 120),
      });
    };
    reader.onerror = () => reject(new Error('Failed to read PDF file.'));
    reader.readAsDataURL(file);
  });
}

export function downloadBase64Document(doc) {
  if (!doc?.data) return;
  const byteString = atob(doc.data);
  const bytes = new Uint8Array(byteString.length);
  for (let i = 0; i < byteString.length; i += 1) {
    bytes[i] = byteString.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: doc.ct || 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = doc.doc_nam || 'gst-notice.pdf';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
