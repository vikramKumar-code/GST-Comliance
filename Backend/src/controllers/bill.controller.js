const Bill = require('../models/Bill');
const AuditLog = require('../models/AuditLog'); // ✅ Added for financial tracking
const ApiError = require('../utils/apiError');
const { resolveWorkspaceId, escapeRegex } = require('../utils/workspaceHelper');
const {
  calculateInvoiceTotals,
  extractStateCode,
  isValidGstSlab,
  isValidIndianStateCode
} = require('../utils/taxCalculator');
const { isValidGstin } = require('../utils/gstin');

function parseBillBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1') return true;
  if (value === 0 || value === '0') return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', 'yes', 'y'].includes(normalized)) return true;
    if (['false', 'no', 'n'].includes(normalized)) return false;
  }
  return null;
}

/**
 * Keep manual bill entry and Excel import on the same GST calculation path.
 */
function calculateBillTotals(lineItems, vendorGstin, vendorStateCode, buyerGstin, placeOfSupply, isReverseCharge) {
  const pos = extractStateCode(placeOfSupply) || extractStateCode(buyerGstin);
  const supplierState = extractStateCode(vendorGstin) || extractStateCode(vendorStateCode);
  if (!pos && lineItems.some((item) => Number(item.gstRate) > 0 && item.taxPreference !== 'EXEMPT' && item.taxPreference !== 'NIL' && item.taxPreference !== 'NON_GST')) {
    throw ApiError.validationError('Place of Supply is required to calculate purchase GST correctly.');
  }
  if (!supplierState && lineItems.some((item) => Number(item.gstRate) > 0 && !item.igstAmount && !item.cgstAmount && !item.sgstAmount)) {
    throw ApiError.validationError('Enter the vendor GSTIN or vendor state to determine whether CGST/SGST or IGST applies.');
  }
  for (const item of lineItems) {
    const taxPreference = String(item.taxPreference || 'TAXABLE').toUpperCase();
    const rate = taxPreference === 'TAXABLE' ? Number(item.gstRate || 0) : 0;
    const quantity = Math.max(0, Number(item.quantity) || 1);
    const unitRate = Math.max(0, Number(item.rate) || 0);
    const discount = Math.max(0, Number(item.discount) || 0);
    if (discount > quantity * unitRate) {
      throw ApiError.validationError('Discount cannot exceed the line item value.');
    }
    if (!isValidGstSlab(rate)) {
      throw ApiError.validationError(`GST rate ${rate}% is not supported. Use a valid GST slab.`);
    }
  }

  const totals = calculateInvoiceTotals(lineItems, supplierState, pos, { isReverseCharge });
  return {
    ...totals,
    grandTotal: isReverseCharge ? totals.subTotal : totals.grandTotal,
    calculatedItems: totals.calculatedItems.map((item) => ({
      ...item,
      totalAmount: isReverseCharge ? item.taxableAmount : item.totalAmount,
      description: item.description || item.name || 'Expense item'
    }))
  };
}

exports.listBills = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const { category, status, startDate, endDate, q, page = 1, limit = 50 } = req.query;
    const filter = { workspaceId };

    if (category) filter.category = String(category).trim();
    if (status) filter.status = String(status).trim();

    // ✅ FIX 2: UTC Safe Date Filtering (Prevents off-by-one timezone errors)
    if (startDate || endDate) {
      filter.billDate = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setUTCHours(0, 0, 0, 0);
        filter.billDate.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setUTCHours(23, 59, 59, 999);
        filter.billDate.$lte = end;
      }
    }

    if (q) {
      const escaped = escapeRegex(String(q).trim());
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { billNumber: regex },
        { vendorName: regex },
        { vendorGstin: regex }
      ];
    }

    const skip = (Math.max(1, Number(page)) - 1) * Math.min(100, Math.max(1, Number(limit)));
    const actualLimit = Math.min(100, Math.max(1, Number(limit)));

    const [bills, total] = await Promise.all([
      Bill.find(filter)
        .sort({ billDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(actualLimit)
        .lean(),
      Bill.countDocuments(filter)
    ]);

    res.status(200).json({
      success: true,
      data: bills,
      pagination: {
        page: Number(page),
        limit: actualLimit,
        total,
        totalPages: Math.ceil(total / actualLimit)
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.getBill = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const bill = await Bill.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!bill) throw ApiError.notFound('Bill not found in this workspace.');

    res.status(200).json({ success: true, data: bill });
  } catch (error) {
    next(error);
  }
};

exports.createBill = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const {
      billNumber, vendorName, vendorGstin = '', billDate, dueDate,
      category = 'Expense', lineItems = [], status = 'Pending', notes = '',
      placeOfSupply = '', vendorStateCode = '', isReverseCharge = false, itcEligible = true,
      documentType = 'INVOICE'
    } = req.body;

    if (!billNumber || !billNumber.trim()) throw ApiError.validationError('Bill number is required.');
    if (!vendorName || !vendorName.trim()) throw ApiError.validationError('Vendor name is required.');
    if (!lineItems || lineItems.length === 0) throw ApiError.validationError('At least one bill item is required.');
    const cleanVendorGstin = String(vendorGstin).trim().toUpperCase();
    if (cleanVendorGstin && !isValidGstin(cleanVendorGstin)) {
      throw ApiError.validationError('Vendor GSTIN is invalid. Correct it or leave it blank for an unregistered supplier.');
    }
    const cleanVendorStateCode = extractStateCode(vendorStateCode) || '';
    if (vendorStateCode && !isValidIndianStateCode(cleanVendorStateCode)) {
      throw ApiError.validationError('Vendor State must be a valid state code or state name.');
    }
    if (cleanVendorGstin && cleanVendorStateCode && cleanVendorGstin.slice(0, 2) !== cleanVendorStateCode) {
      throw ApiError.validationError('Vendor State does not match the state code in Vendor GSTIN.');
    }
    const cleanPos = extractStateCode(placeOfSupply) || extractStateCode(req.gstin);
    const explicitPos = extractStateCode(placeOfSupply);
    if (placeOfSupply && (!explicitPos || (!isValidIndianStateCode(explicitPos) && !['96', '97'].includes(explicitPos)))) {
      throw ApiError.validationError('Place of Supply must be a valid state code or state name.');
    }
    const cleanDocumentType = String(documentType || 'INVOICE').trim().toUpperCase();
    if (!['INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(cleanDocumentType)) {
      throw ApiError.validationError('Document Type must be Invoice, Credit Note, or Debit Note.');
    }
    const cleanReverseCharge = parseBillBoolean(isReverseCharge);
    const cleanItcEligible = parseBillBoolean(itcEligible);
    if (cleanReverseCharge === null) throw ApiError.validationError('Reverse charge must be Yes/No or True/False.');
    if (cleanItcEligible === null) throw ApiError.validationError('ITC Eligible must be Yes/No or True/False.');
    const cleanCategory = category === 'Raw Material' ? 'Inventory' : category;

    const totals = calculateBillTotals(
      lineItems,
      cleanVendorGstin,
      cleanVendorStateCode,
      req.gstin,
      cleanPos,
      cleanReverseCharge
    );

    const bill = await Bill.create({
      workspaceId,
      billNumber: billNumber.trim(),
      documentType: cleanDocumentType,
      vendorName: vendorName.trim(),
      vendorGstin: cleanVendorGstin,
      vendorStateCode: cleanVendorStateCode,
      placeOfSupply: cleanPos,
      billDate: billDate ? new Date(billDate) : new Date(),
      dueDate: dueDate ? new Date(dueDate) : null,
      category: cleanCategory,
      lineItems: totals.calculatedItems,
      subTotal: totals.subTotal,
      totalCgst: totals.totalCgst,
      totalSgst: totals.totalSgst,
      totalIgst: totals.totalIgst,
      totalCess: totals.totalCess,
      totalTax: totals.totalTax,
      grandTotal: totals.grandTotal,
      status,
      isReverseCharge: cleanReverseCharge,
      itcEligible: cleanItcEligible,
      notes: notes.trim()
    });

    // ✅ FIX 3: Audit Log
    await AuditLog.create({
      workspaceId,
      userId: req.user?._id || null,
      gstin: req.gstin || null,
      action: 'BILL_CREATE',
      status: 'SUCCESS',
      metadata: { billId: bill._id, billNumber: bill.billNumber, grandTotal: bill.grandTotal }
    }).catch(() => { });

    res.status(201).json({ success: true, data: bill });
  } catch (error) {
    next(error);
  }
};

exports.updateBill = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const bill = await Bill.findOne({ _id: req.params.id, workspaceId });
    if (!bill) throw ApiError.notFound('Bill not found in this workspace.');

    const {
      billNumber, vendorName, vendorGstin, billDate, dueDate, category, status, notes, lineItems,
      vendorStateCode, placeOfSupply, isReverseCharge, itcEligible, documentType
    } = req.body;

    if (billNumber) bill.billNumber = billNumber.trim();
    if (vendorName) bill.vendorName = vendorName.trim();
    if (vendorGstin !== undefined) {
      const cleanVendorGstin = String(vendorGstin).trim().toUpperCase();
      if (cleanVendorGstin && !isValidGstin(cleanVendorGstin)) {
        throw ApiError.validationError('Vendor GSTIN is invalid. Correct it or leave it blank for an unregistered supplier.');
      }
      bill.vendorGstin = cleanVendorGstin;
    }
    if (vendorStateCode !== undefined) {
      const cleanVendorStateCode = extractStateCode(vendorStateCode) || '';
      if (vendorStateCode && !isValidIndianStateCode(cleanVendorStateCode)) {
        throw ApiError.validationError('Vendor State must be a valid state code or state name.');
      }
      if (bill.vendorGstin && cleanVendorStateCode && bill.vendorGstin.slice(0, 2) !== cleanVendorStateCode) {
        throw ApiError.validationError('Vendor State does not match the state code in Vendor GSTIN.');
      }
      bill.vendorStateCode = cleanVendorStateCode;
    }
    if (billDate) bill.billDate = new Date(billDate);
    if (dueDate !== undefined) bill.dueDate = dueDate ? new Date(dueDate) : null;
    if (category) bill.category = category === 'Raw Material' ? 'Inventory' : category;
    if (status) bill.status = status;
    if (notes !== undefined) bill.notes = notes;
    if (placeOfSupply !== undefined) {
      const cleanPos = extractStateCode(placeOfSupply);
      if (placeOfSupply && (!cleanPos || (!isValidIndianStateCode(cleanPos) && !['96', '97'].includes(cleanPos)))) {
        throw ApiError.validationError('Place of Supply must be a valid state code or state name.');
      }
      bill.placeOfSupply = cleanPos || extractStateCode(req.gstin);
    }
    if (isReverseCharge !== undefined) {
      const cleanReverseCharge = parseBillBoolean(isReverseCharge);
      if (cleanReverseCharge === null) throw ApiError.validationError('Reverse charge must be Yes/No or True/False.');
      bill.isReverseCharge = cleanReverseCharge;
    }
    if (itcEligible !== undefined) {
      const cleanItcEligible = parseBillBoolean(itcEligible);
      if (cleanItcEligible === null) throw ApiError.validationError('ITC Eligible must be Yes/No or True/False.');
      bill.itcEligible = cleanItcEligible;
    }
    if (documentType !== undefined) {
      const cleanDocumentType = String(documentType).trim().toUpperCase();
      if (!['INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE'].includes(cleanDocumentType)) {
        throw ApiError.validationError('Document Type must be Invoice, Credit Note, or Debit Note.');
      }
      bill.documentType = cleanDocumentType;
    }

    if (bill.vendorGstin && bill.vendorStateCode && bill.vendorGstin.slice(0, 2) !== bill.vendorStateCode) {
      throw ApiError.validationError('Vendor State does not match the state code in Vendor GSTIN.');
    }

    if (lineItems || vendorGstin !== undefined || vendorStateCode !== undefined || placeOfSupply !== undefined || isReverseCharge !== undefined) {
      const itemsToCalc = lineItems || bill.lineItems;
      const vendorToCalc = vendorGstin !== undefined ? vendorGstin : bill.vendorGstin;
      const posToCalc = placeOfSupply !== undefined ? bill.placeOfSupply : (bill.placeOfSupply || req.gstin);

      const totals = calculateBillTotals(
        itemsToCalc,
        vendorToCalc,
        bill.vendorStateCode,
        req.gstin,
        posToCalc,
        bill.isReverseCharge
      );

      bill.lineItems = totals.calculatedItems;
      bill.subTotal = totals.subTotal;
      bill.totalCgst = totals.totalCgst;
      bill.totalSgst = totals.totalSgst;
      bill.totalIgst = totals.totalIgst;
      bill.totalCess = totals.totalCess;
      bill.totalTax = totals.totalTax;
      bill.grandTotal = totals.grandTotal;
    }

    await bill.save();

    // ✅ FIX 3: Audit Log
    await AuditLog.create({
      workspaceId,
      userId: req.user?._id || null,
      gstin: req.gstin || null,
      action: 'BILL_UPDATE',
      status: 'SUCCESS',
      metadata: { billId: bill._id, billNumber: bill.billNumber }
    }).catch(() => { });

    res.status(200).json({ success: true, data: bill });
  } catch (error) {
    next(error);
  }
};

exports.deleteBill = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const deleted = await Bill.findOneAndDelete({ _id: req.params.id, workspaceId });
    if (!deleted) throw ApiError.notFound('Bill not found in this workspace.');

    // ✅ FIX 3: Audit Log
    await AuditLog.create({
      workspaceId,
      userId: req.user?._id || null,
      gstin: req.gstin || null,
      action: 'BILL_DELETE',
      status: 'SUCCESS',
      metadata: { billId: deleted._id, billNumber: deleted.billNumber, vendorName: deleted.vendorName }
    }).catch(() => { });

    res.status(200).json({ success: true, message: 'Bill deleted successfully.' });
  } catch (error) {
    next(error);
  }
};

exports.deleteAllBills = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const filter = { workspaceId };
    const period = req.query?.period || req.body?.period;
    if (period && typeof period === 'string' && /^(0[1-9]|1[0-2])\d{4}$/.test(period.trim())) {
      const p = period.trim();
      const m = parseInt(p.slice(0, 2), 10);
      const y = parseInt(p.slice(2), 10);
      filter.billDate = {
        $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0)),
        $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999))
      };
    }

    const count = await Bill.countDocuments(filter);
    if (count === 0) {
      return res.status(200).json({
        success: true,
        message: 'No purchase bills found to delete in this workspace.',
        deletedCount: 0
      });
    }

    const result = await Bill.deleteMany(filter);

    await AuditLog.create({
      workspaceId,
      userId: req.user?._id || req.userId || null,
      gstin: req.gstin || null,
      action: 'BILLS_BULK_DELETE',
      status: 'SUCCESS',
      metadata: { deletedCount: result.deletedCount, period: period || 'ALL' }
    }).catch(() => { });

    res.status(200).json({
      success: true,
      message: `Successfully deleted all ${result.deletedCount} purchase bill(s).`,
      deletedCount: result.deletedCount
    });
  } catch (error) {
    next(error);
  }
};