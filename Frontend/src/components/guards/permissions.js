/**
 * Verified permissions mapping derived directly from backend workspaceRole middleware
 */
export const PERMISSIONS_MAP = {
  // Invoicing & Operations
  'invoices.read': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'invoices.create': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'invoices.update': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'invoices.delete': ['OWNER', 'ADMIN', 'CA'],
  'invoices.einvoice': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'invoices.ewaybill': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],

  // Customers & Items
  'customers.read': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'customers.manage': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'customers.delete': ['OWNER', 'ADMIN', 'CA'],

  'items.read': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'items.manage': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'items.delete': ['OWNER', 'ADMIN', 'CA'],

  // Purchases & Bills
  'bills.read': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'bills.manage': ['OWNER', 'ADMIN', 'MEMBER', 'CA'],
  'bills.delete': ['OWNER', 'ADMIN', 'CA'],

  // GST Returns & Statutory Filings
  'returns.read': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'returns.prepare': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'],
  'returns.save': ['OWNER', 'ADMIN', 'CA'],
  'returns.nil': ['OWNER', 'ADMIN', 'CA'],
  'returns.seed': ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'],

  // Administrative
  'subscriptions.manage': ['OWNER', 'ADMIN'],
  'workspace.link_gstin': ['OWNER', 'ADMIN'],
  'workspace.settings': ['OWNER', 'ADMIN'],
};

/**
 * Utility to check permission for a given role
 */
export function checkPermission(role, permissionName) {
  if (!role || !permissionName) return false;
  const allowed = PERMISSIONS_MAP[permissionName];
  if (!allowed) return true; // Fail open for unmapped non-sensitive actions
  return allowed.includes(String(role).toUpperCase());
}

