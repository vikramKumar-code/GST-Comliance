'use strict';

const Joi = require('joi');

const DD_MM_YYYY_REGEX =
  /^((0[1-9]|[12][0-9]|3[01])[-](0[1-9]|1[012])[-]((19|20)\d\d))$/;
const PERIOD_REGEX = /^(0[1-9]|1[0-2])(19|20)\d{2}$/;

const amountField = Joi.number().min(0).max(9999999999999.99);

const departmentAttachmentInputSchema = Joi.object({
  doc_nam: Joi.string().trim().min(1).max(120).required(),
  ct: Joi.string().trim().min(3).max(100).default('application/pdf'),
  data: Joi.string().max(4000000).allow('').optional(),
  atta_ref_no: Joi.string().trim().max(64).allow('').optional(),
  role: Joi.string().valid('NOTICE', 'REPLY', 'EVIDENCE').default('NOTICE')
});

const departmentNoticeCreateSchema = Joi.object({
  noticeNumber: Joi.string().trim().min(1).max(64).required(),
  arn: Joi.string().trim().max(64).allow('').optional(),
  formType: Joi.string()
    .valid('ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'SCN', 'REG-03', 'ADT-01', 'ORDER', 'OTHERS')
    .required(),
  section: Joi.string().trim().max(64).allow('').optional(),
  period: Joi.string().trim().max(20).allow('').optional(),
  fy: Joi.string().trim().max(12).allow('').optional(),
  issueDate: Joi.date().iso().optional(),
  dueDate: Joi.date().iso().allow(null).optional(),
  subject: Joi.string().trim().min(2).max(200).required(),
  description: Joi.string().trim().max(4000).allow('').optional(),
  status: Joi.string()
    .valid('OPEN', 'IN_PROGRESS', 'REPLIED', 'PAID_DRC03', 'CLOSED')
    .optional(),
  demandBreakdown: Joi.object({
    tax: amountField.default(0),
    interest: amountField.default(0),
    penalty: amountField.default(0),
    fee: amountField.default(0),
    total: amountField.optional()
  }).optional(),
  replyFormType: Joi.string().trim().max(32).allow('').optional(),
  replyDraft: Joi.string().trim().max(8000).allow('').optional(),
  attachments: Joi.array().items(departmentAttachmentInputSchema).max(5).optional().default([])
});

const departmentNoticeUpdateSchema = Joi.object({
  arn: Joi.string().trim().max(64).allow('').optional(),
  formType: Joi.string()
    .valid('ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'SCN', 'REG-03', 'ADT-01', 'ORDER', 'OTHERS')
    .optional(),
  section: Joi.string().trim().max(64).allow('').optional(),
  period: Joi.string().trim().max(20).allow('').optional(),
  fy: Joi.string().trim().max(12).allow('').optional(),
  issueDate: Joi.date().iso().optional(),
  dueDate: Joi.date().iso().allow(null).optional(),
  subject: Joi.string().trim().min(2).max(200).optional(),
  description: Joi.string().trim().max(4000).allow('').optional(),
  status: Joi.string()
    .valid('OPEN', 'IN_PROGRESS', 'REPLIED', 'PAID_DRC03', 'CLOSED')
    .optional(),
  demandBreakdown: Joi.object({
    tax: amountField.default(0),
    interest: amountField.default(0),
    penalty: amountField.default(0),
    fee: amountField.default(0),
    total: amountField.optional()
  }).optional(),
  replyFormType: Joi.string().trim().max(32).allow('').optional(),
  replyDraft: Joi.string().trim().max(8000).allow('').optional(),
  replyArn: Joi.string().trim().max(64).allow('').optional(),
  replyDate: Joi.date().iso().allow(null).optional(),
  drc03Arn: Joi.string().trim().max(64).allow('').optional(),
  appendAttachment: departmentAttachmentInputSchema.optional()
}).min(1);

const itcBlockQuerySchema = Joi.object({
  fr_dt: Joi.string().trim().pattern(DD_MM_YYYY_REGEX).optional(),
  to_dt: Joi.string().trim().pattern(DD_MM_YYYY_REGEX).optional()
});

const noticeOverviewQuerySchema = Joi.object({
  period: Joi.string().trim().pattern(PERIOD_REGEX).optional(),
  fr_dt: Joi.string().trim().pattern(DD_MM_YYYY_REGEX).optional(),
  to_dt: Joi.string().trim().pattern(DD_MM_YYYY_REGEX).optional()
});

const portalImportItemSchema = Joi.object({
  noticeNumber: Joi.string().trim().min(1).max(64).required(),
  arn: Joi.string().trim().max(64).allow('').optional(),
  formType: Joi.string()
    .valid('ASMT-10', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'SCN', 'REG-03', 'ADT-01', 'ORDER', 'OTHERS')
    .default('ASMT-10'),
  section: Joi.string().trim().max(64).allow('').optional(),
  period: Joi.string().trim().max(20).allow('').optional(),
  fy: Joi.string().trim().max(12).allow('').optional(),
  issueDate: Joi.date().iso().allow(null).optional(),
  dueDate: Joi.date().iso().allow(null).optional(),
  subject: Joi.string().trim().min(2).max(200).required(),
  description: Joi.string().trim().max(4000).allow('').optional(),
  demandBreakdown: Joi.object({
    tax: amountField.default(0),
    interest: amountField.default(0),
    penalty: amountField.default(0),
    fee: amountField.default(0),
    total: amountField.optional()
  }).optional(),
  source: Joi.string().valid('MANUAL', 'PORTAL_EXTENSION').default('PORTAL_EXTENSION')
});

const departmentNoticePortalImportSchema = Joi.object({
  notices: Joi.array().items(portalImportItemSchema).min(1).max(100).required()
});

module.exports = {
  DD_MM_YYYY_REGEX,
  PERIOD_REGEX,
  departmentNoticeCreateSchema,
  departmentNoticeUpdateSchema,
  departmentNoticePortalImportSchema,
  itcBlockQuerySchema,
  noticeOverviewQuerySchema
};
