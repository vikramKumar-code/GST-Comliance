'use strict';

const express = require('express');
const router = express.Router();
const noticesController = require('../controllers/notices.controller');
const auth = require('../middleware/auth');
const workspaceRole = require('../middleware/workspaceRole');
const { validate } = require('../middleware/validate');
const {
  noticeListQuerySchema,
  noticeDetailsQuerySchema,
  noticeRefIdParamSchema
} = require('../utils/noticeValidation');

const READ_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'];

router.use(auth);

// TaxPro Notice API (NOTCELIST & NOTCEDETAILS)
router.get(
  '/',
  workspaceRole(...READ_ROLES),
  validate(noticeListQuerySchema, 'query'),
  noticesController.getNoticeList
);

router.get(
  '/list',
  workspaceRole(...READ_ROLES),
  validate(noticeListQuerySchema, 'query'),
  noticesController.getNoticeList
);

router.get(
  '/details',
  workspaceRole(...READ_ROLES),
  validate(noticeDetailsQuerySchema, 'query'),
  noticesController.getNoticeDetails
);

router.get(
  '/:refid',
  workspaceRole(...READ_ROLES),
  validate(noticeRefIdParamSchema, 'params'),
  noticesController.getNoticeDetails
);

module.exports = router;
