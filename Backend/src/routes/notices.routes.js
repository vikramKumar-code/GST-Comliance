'use strict';

const express = require('express');
const router = express.Router();
const noticesController = require('../controllers/notices.controller');
const auth = require('../middleware/auth');
const workspaceRole = require('../middleware/workspaceRole');
const { validate } = require('../middleware/validate');
const {
  departmentNoticeCreateSchema,
  departmentNoticeUpdateSchema,
  departmentNoticePortalImportSchema,
  itcBlockQuerySchema,
  noticeOverviewQuerySchema
} = require('../utils/noticeValidation');

const READ_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER', 'CA'];
const WRITE_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'CA'];

router.use(auth);

// Live Notice Risk Shield, Rule 86A ITC Block & Electronic Ledgers
router.get(
  '/overview',
  workspaceRole(...READ_ROLES),
  validate(noticeOverviewQuerySchema, 'query'),
  noticesController.getOverview
);

router.post(
  '/live-risk-check',
  workspaceRole(...READ_ROLES),
  noticesController.runLiveRiskCheck
);

router.get(
  '/itc-block',
  workspaceRole(...READ_ROLES),
  validate(itcBlockQuerySchema, 'query'),
  noticesController.getItcBlockTransactions
);

router.get(
  '/ledgers',
  workspaceRole(...READ_ROLES),
  noticesController.getLedgerDetails
);

// Officer / Department Notices Register (ASMT-10 / DRC-01 / SCN / Orders)
router.get(
  '/department',
  workspaceRole(...READ_ROLES),
  noticesController.listDepartmentNotices
);

router.post(
  '/department',
  workspaceRole(...WRITE_ROLES),
  validate(departmentNoticeCreateSchema, 'body'),
  noticesController.createDepartmentNotice
);

router.post(
  '/department/import-portal',
  workspaceRole(...WRITE_ROLES),
  validate(departmentNoticePortalImportSchema, 'body'),
  noticesController.importPortalNotices
);

router.patch(
  '/department/:id',
  workspaceRole(...WRITE_ROLES),
  validate(departmentNoticeUpdateSchema, 'body'),
  noticesController.updateDepartmentNotice
);

router.delete(
  '/department/:id',
  workspaceRole(...WRITE_ROLES),
  noticesController.deleteDepartmentNotice
);

router.get(
  '/department/:id/attachment/:attIndex',
  workspaceRole(...READ_ROLES),
  noticesController.getDepartmentAttachment
);

module.exports = router;
