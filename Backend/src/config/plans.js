'use strict';

const UNLIMITED_LIMIT_VALUE = 999999;

const PLANS_CATALOG = [
  {
    id: 'FREE',
    name: 'Starter Trial',
    badge: '14-Day Trial',
    monthlyPrice: 0,
    yearlyPrice: 0,
    description: 'Perfect for small retailers and evaluating GST compliance workflows.',
    features: [
      '1 GSTIN / Workspace',
      'Up to 50 Invoices per month',
      'GSTR-1, 2B, and 3B Previews',
      'Basic Sales & Purchase Registers',
      'Community Support'
    ],
    limits: {
      maxClients: 1,
      maxInvoicesPerMonth: 50,
      gstinsAllowed: 1,
      invoicesPerMonth: 50,
      isUnlimitedClients: false,
      isUnlimitedInvoices: false,
      livePortalUpload: false,
      einvoiceAllowed: false
    }
  },
  {
    id: 'PRO',
    name: 'Professional Compliance',
    badge: 'Most Popular',
    popular: true,
    monthlyPrice: 999,
    yearlyPrice: 9999,
    description: 'Ideal for growing businesses requiring live portal filing & e-invoicing.',
    features: [
      'Up to 3 Linked GSTINs',
      'Unlimited Sales Invoices & Bills',
      'Live GSTR-1 & 3B Portal Upload / Filing',
      'Automated E-Invoicing & IRN Generation',
      'GSTR-2B vs Books ITC Matching',
      'Audit Trail & History Tracking',
      'Priority Email & Chat Support'
    ],
    limits: {
      maxClients: 3,
      maxInvoicesPerMonth: UNLIMITED_LIMIT_VALUE,
      gstinsAllowed: 3,
      invoicesPerMonth: UNLIMITED_LIMIT_VALUE,
      isUnlimitedClients: false,
      isUnlimitedInvoices: true,
      livePortalUpload: true,
      einvoiceAllowed: true
    }
  },
  {
    id: 'ENTERPRISE',
    name: 'Enterprise / CA Multi-Org',
    badge: 'Full Power',
    monthlyPrice: 2999,
    yearlyPrice: 29999,
    description: 'Complete multi-organization suite for CAs, tax practitioners, and enterprises.',
    features: [
      'Unlimited GSTINs & Workspaces',
      'Unlimited Team Members with RBAC',
      'Bulk Excel & Tally Data Ingestion',
      'Automated ITC Refund Estimation',
      'High-throughput E-Invoice & E-Way Bill APIs',
      'Multi-tenant Group Compliance Reports',
      'Dedicated CA Account Manager'
    ],
    limits: {
      maxClients: UNLIMITED_LIMIT_VALUE,
      maxInvoicesPerMonth: UNLIMITED_LIMIT_VALUE,
      gstinsAllowed: UNLIMITED_LIMIT_VALUE,
      invoicesPerMonth: UNLIMITED_LIMIT_VALUE,
      isUnlimitedClients: true,
      isUnlimitedInvoices: true,
      livePortalUpload: true,
      einvoiceAllowed: true
    }
  }
];

const PLAN_PRICES = PLANS_CATALOG.reduce((acc, plan) => {
  acc[plan.id] = {
    monthly: plan.monthlyPrice,
    yearly: plan.yearlyPrice
  };
  return acc;
}, {});

function getPlanById(planId) {
  const normalized = String(planId || '').trim().toUpperCase();
  return PLANS_CATALOG.find((p) => p.id === normalized) || null;
}

function getPlanPrice(planId, billingCycle = 'MONTHLY') {
  const plan = getPlanById(planId);
  if (!plan) return 0;
  return String(billingCycle || 'MONTHLY').toUpperCase() === 'YEARLY'
    ? plan.yearlyPrice
    : plan.monthlyPrice;
}

function getWorkspaceLimitsForPlan(planId) {
  const plan = getPlanById(planId) || PLANS_CATALOG[0];
  return {
    maxClients: plan.limits.maxClients,
    maxInvoicesPerMonth: plan.limits.maxInvoicesPerMonth
  };
}

module.exports = {
  UNLIMITED_LIMIT_VALUE,
  PLANS_CATALOG,
  PLAN_PRICES,
  getPlanById,
  getPlanPrice,
  getWorkspaceLimitsForPlan
};

