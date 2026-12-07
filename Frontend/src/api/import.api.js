import client from './client';

/**
 * Bulk import sales invoices
 * @param {Array<Object>} rows
 * @param {Object} options - { skipDuplicates?: boolean }
 */
export const importInvoices = async (rows, options = {}) => {
  const response = await client.post('/import/invoices', { rows, options });
  return response?.data ?? response;
};

/**
 * Bulk import purchase bills
 * @param {Array<Object>} rows
 * @param {Object} options - { skipDuplicates?: boolean }
 */
export const importBills = async (rows, options = {}) => {
  const response = await client.post('/import/bills', { rows, options });
  return response?.data ?? response;
};
