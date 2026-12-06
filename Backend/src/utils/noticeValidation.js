'use strict';

const Joi = require('joi');

const NOTICE_DATE_REGEX = /^\d{2}[-/]\d{2}[-/]\d{4}$/;
const NOTICE_REFID_REGEX = /^[A-Za-z0-9_./:-]{1,100}$/;

const booleanishField = Joi.alternatives().try(
  Joi.boolean(),
  Joi.string().trim().lowercase().valid('true', 'false', '1', '0')
);

const noticeListQuerySchema = Joi.object({
  date: Joi.string()
    .trim()
    .allow('')
    .custom((value, helpers) => {
      if (!value) return undefined;
      if (!NOTICE_DATE_REGEX.test(value)) {
        return helpers.error('string.pattern.base');
      }
      return value;
    }, 'noticeDate')
    .optional()
    .messages({
      'string.pattern.base': 'Notice filter date must be in DD-MM-YYYY or DD/MM/YYYY format.'
    }),
  forceSync: booleanishField.optional()
});

const noticeDetailsQuerySchema = Joi.object({
  refid: Joi.string()
    .trim()
    .pattern(NOTICE_REFID_REGEX)
    .required()
    .messages({
      'any.required': 'Notice reference ID (refid) is required.',
      'string.empty': 'Notice reference ID (refid) is required.',
      'string.pattern.base': 'Notice reference ID (refid) contains invalid characters.'
    }),
  forceSync: booleanishField.optional()
});

const noticeRefIdParamSchema = Joi.object({
  refid: Joi.string()
    .trim()
    .pattern(NOTICE_REFID_REGEX)
    .required()
    .messages({
      'any.required': 'Notice reference ID (refid) is required.',
      'string.empty': 'Notice reference ID (refid) is required.',
      'string.pattern.base': 'Notice reference ID (refid) contains invalid characters.'
    })
});

module.exports = {
  NOTICE_DATE_REGEX,
  NOTICE_REFID_REGEX,
  noticeListQuerySchema,
  noticeDetailsQuerySchema,
  noticeRefIdParamSchema
};
