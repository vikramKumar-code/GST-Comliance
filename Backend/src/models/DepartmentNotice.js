const mongoose = require('mongoose');

const departmentAttachmentSchema = new mongoose.Schema(
  {
    doc_nam: { type: String, required: true, trim: true, maxlength: 120 },
    ct: { type: String, required: true, trim: true, default: 'application/pdf' },
    data: { type: String, default: '' }, // Base64 PDF payload per Download Document schema
    atta_ref_no: { type: String, trim: true, default: '' },
    role: { type: String, enum: ['NOTICE', 'REPLY', 'EVIDENCE'], default: 'NOTICE' },
    uploadedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const departmentNoticeSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true
    },
    gstin: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      index: true
    },
    noticeNumber: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64
    },
    arn: {
      type: String,
      trim: true,
      maxlength: 64,
      default: ''
    },
    formType: {
      type: String,
      required: true,
      enum: ['ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'SCN', 'REG-03', 'ADT-01', 'ORDER', 'OTHERS'],
      default: 'ASMT-10',
      index: true
    },
    section: {
      type: String,
      trim: true,
      maxlength: 64,
      default: ''
    },
    period: {
      type: String,
      trim: true,
      maxlength: 20,
      default: ''
    },
    fy: {
      type: String,
      trim: true,
      maxlength: 12,
      default: ''
    },
    issueDate: {
      type: Date,
      required: true,
      default: Date.now
    },
    dueDate: {
      type: Date,
      default: null,
      index: true
    },
    subject: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200
    },
    description: {
      type: String,
      trim: true,
      maxlength: 4000,
      default: ''
    },
    status: {
      type: String,
      enum: ['OPEN', 'IN_PROGRESS', 'REPLIED', 'PAID_DRC03', 'CLOSED'],
      default: 'OPEN',
      index: true
    },
    demandBreakdown: {
      tax: { type: Number, default: 0, min: 0 },
      interest: { type: Number, default: 0, min: 0 },
      penalty: { type: Number, default: 0, min: 0 },
      fee: { type: Number, default: 0, min: 0 },
      total: { type: Number, default: 0, min: 0 }
    },
    replyFormType: {
      type: String,
      trim: true,
      maxlength: 32,
      default: '' // e.g. ASMT-11, DRC-06, DRC-03
    },
    replyDraft: {
      type: String,
      trim: true,
      maxlength: 8000,
      default: ''
    },
    replyArn: {
      type: String,
      trim: true,
      maxlength: 64,
      default: ''
    },
    replyDate: {
      type: Date,
      default: null
    },
    drc03Arn: {
      type: String,
      trim: true,
      maxlength: 64,
      default: ''
    },
    attachments: {
      type: [departmentAttachmentSchema],
      default: []
    },
    source: {
      type: String,
      enum: ['MANUAL', 'PORTAL_EXTENSION'],
      default: 'MANUAL'
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  { timestamps: true }
);

departmentNoticeSchema.index({ workspaceId: 1, status: 1, dueDate: 1 });
departmentNoticeSchema.index({ workspaceId: 1, noticeNumber: 1 });

module.exports = mongoose.model('DepartmentNotice', departmentNoticeSchema);

