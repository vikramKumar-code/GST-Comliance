const mongoose = require('mongoose');

const workspaceSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      default: 'My Organization'
    },
    tradeName: {
      type: String,
      trim: true,
      default: ''
    },
    address: {
      type: String,
      trim: true,
      default: ''
    },
    stateCode: {
      type: String,
      trim: true,
      default: ''
    },
    stateName: {
      type: String,
      trim: true,
      default: ''
    },
    pincode: {
      type: String,
      trim: true,
      default: ''
    },
    phone: {
      type: String,
      trim: true,
      default: ''
    },
    gstin: {
      type: String,
      trim: true,
      uppercase: true
    },
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'SUSPENDED'],
      default: 'ACTIVE',
      required: true
    },
    subscription: {
      plan: {
        type: String,
        enum: ['FREE', 'PRO', 'ENTERPRISE'],
        default: 'FREE'
      },
      status: {
        type: String,
        enum: ['ACTIVE', 'TRIAL', 'EXPIRED', 'CANCELLED'],
        default: 'TRIAL'
      },
      billingCycle: {
        type: String,
        enum: ['MONTHLY', 'YEARLY'],
        default: 'MONTHLY'
      },
      validUntil: {
        type: Date,
        default: () => new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)
      },
      paymentProvider: {
        type: String,
        default: 'RAZORPAY'
      },
      paymentId: {
        type: String,
        default: ''
      },
      orderId: {
        type: String,
        default: ''
      },
      pendingOrder: {
        orderId: { type: String, default: '' },
        planId: { type: String, default: '' },
        billingCycle: { type: String, default: '' },
        amount: { type: Number, default: 0 },
        createdAt: { type: Date, default: null }
      }
    },
    gstPortalSession: {
      username: { type: String, default: null },
      gstTokenEnc: { type: String, default: null },
      expiresAt: { type: Date, default: null },
      cookies: { type: Array, default: [] },
      storageEnc: { type: String, default: null }
    },
    gstPortalCredentials: {
      username: { type: String, trim: true, default: '' },
      passwordEnc: { type: String, default: null },
      updatedAt: { type: Date, default: null }
    },
    einvoiceCredentials: {
      username: { type: String, trim: true, default: '' },
      passwordEnc: { type: String, default: null },
      updatedAt: { type: Date, default: null }
    },
    limits: {
      maxClients: {
        type: Number,
        default: 1
      },
      maxInvoicesPerMonth: {
        type: Number,
        default: 50
      }
    }
  },
  { timestamps: true }
);

workspaceSchema.index(
  { gstin: 1 },
  {
    unique: true,
    partialFilterExpression: { gstin: { $type: 'string' } }
  }
);

workspaceSchema.methods.isSuspended = function () {
  return this.status === 'SUSPENDED';
};

workspaceSchema.methods.isSubscriptionActive = function () {
  if (this.subscription?.status === 'EXPIRED' || this.subscription?.status === 'CANCELLED') {
    return false;
  }
  if (this.subscription?.validUntil && new Date() > new Date(this.subscription.validUntil)) {
    return false;
  }
  return true;
};

workspaceSchema.methods._setEncryptedCredentials = function (field, username, plainPassword) {
  const { encrypt } = require('../utils/crypto');
  if (!this[field]) {
    this[field] = {};
  }
  if (username !== undefined) {
    this[field].username = String(username).trim();
  }
  if (plainPassword !== undefined) {
    if (plainPassword) {
      this[field].passwordEnc = encrypt(String(plainPassword));
    } else {
      this[field].passwordEnc = undefined;
    }
    this[field].updatedAt = new Date();
  }
};

workspaceSchema.methods._getDecryptedPassword = function (field) {
  const { decrypt } = require('../utils/crypto');
  const passwordEnc = this[field]?.passwordEnc;
  if (!passwordEnc) return null;
  try {
    return decrypt(passwordEnc);
  } catch {
    return null;
  }
};

workspaceSchema.methods.setPortalCredentials = function (username, plainPassword) {
  this._setEncryptedCredentials('gstPortalCredentials', username, plainPassword);
};

workspaceSchema.methods.getPortalPassword = function () {
  return this._getDecryptedPassword('gstPortalCredentials');
};

workspaceSchema.methods.hasPortalCredentials = function () {
  return Boolean(this.gstPortalCredentials?.passwordEnc);
};

workspaceSchema.methods.setEinvoiceCredentials = function (username, plainPassword) {
  this._setEncryptedCredentials('einvoiceCredentials', username, plainPassword);
};

workspaceSchema.methods.getEinvoicePassword = function () {
  return this._getDecryptedPassword('einvoiceCredentials');
};

workspaceSchema.methods.hasEinvoiceCredentials = function () {
  return Boolean(this.einvoiceCredentials?.username && this.einvoiceCredentials?.passwordEnc);
};

module.exports = mongoose.model('Workspace', workspaceSchema);

