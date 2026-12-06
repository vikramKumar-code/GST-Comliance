const mongoose = require('mongoose');

const gstr1DocSeriesSchema = new mongoose.Schema(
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
      uppercase: true
    },
    period: {
      type: String,
      required: true,
      trim: true
    },
    source: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      default: 'FLIPKART_SUMMARY'
    },
    docNum: {
      type: Number,
      default: 1,
      min: 1,
      max: 12
    },
    from: {
      type: String,
      required: true,
      trim: true
    },
    to: {
      type: String,
      required: true,
      trim: true
    },
    totnum: {
      type: Number,
      required: true,
      min: 0
    },
    cancel: {
      type: Number,
      required: true,
      min: 0,
      default: 0
    },
    net_issue: {
      type: Number,
      required: true,
      min: 0
    }
  },
  { timestamps: true }
);

gstr1DocSeriesSchema.index(
  { workspaceId: 1, gstin: 1, period: 1, source: 1, docNum: 1, from: 1, to: 1 },
  { unique: true, name: 'idx_gstr1_doc_series_unique' }
);

module.exports = mongoose.model('Gstr1DocSeries', gstr1DocSeriesSchema);

