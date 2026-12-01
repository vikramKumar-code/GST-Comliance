import client from './client';

export const getNoticesOverview = (params = {}) =>
  client.get('/notices/overview', { params });

export const runLiveRiskCheck = (payload = {}) =>
  client.post('/notices/live-risk-check', payload);

export const getItcBlockTransactions = (params = {}) =>
  client.get('/notices/itc-block', { params });

export const getNoticeLedger = (params = {}) =>
  client.get('/notices/ledgers', { params });

// Officer / Department Notices (ASMT-10 / DRC-01 / SCN / Orders)
export const listDepartmentNotices = (params = {}) =>
  client.get('/notices/department', { params });

export const createDepartmentNotice = (payload) =>
  client.post('/notices/department', payload);

export const updateDepartmentNotice = (id, payload) =>
  client.patch(`/notices/department/${id}`, payload);

export const deleteDepartmentNotice = (id) =>
  client.delete(`/notices/department/${id}`);

export const downloadDepartmentAttachment = (id, attIndex) =>
  client.get(`/notices/department/${id}/attachment/${attIndex}`);
