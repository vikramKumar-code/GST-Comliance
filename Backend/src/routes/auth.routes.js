const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const userAuthController = require('../controllers/userAuth.controller');
const auth = require('../middleware/auth');
const workspaceRole = require('../middleware/workspaceRole');
const { otpLimiter, otpVerifyLimiter, authLimiter } = require('../middleware/rateLimit');
const {
  validate,
  requestOtpSchema,
  verifyOtpSchema,
  evcOtpSchema,
  signupSchema,
  signinSchema,
  googleAuthSchema,
  switchWorkspaceSchema,
  linkGstinSchema,
  switchRoleSchema
} = require('../middleware/validate');

// Taxpayer GSTIN OTP Authentication (Existing)
router.post('/otp/request', validate(requestOtpSchema), otpLimiter, authController.requestOtp);
router.post('/otp/verify', validate(verifyOtpSchema), otpVerifyLimiter, authController.verifyOtp);
router.post('/token/refresh', auth, otpLimiter, authController.refreshToken);
router.post('/otp/evc', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), validate(evcOtpSchema), otpLimiter, authController.requestEvcOtp);

// Standard User & OAuth 2.0 Authentication (with credential rate limiting)
router.post('/signup', authLimiter, validate(signupSchema), userAuthController.signup);
router.post('/register', authLimiter, validate(signupSchema), userAuthController.signup);
router.post('/signin', authLimiter, validate(signinSchema), userAuthController.signin);
router.post('/login', authLimiter, validate(signinSchema), userAuthController.signin);
router.post('/google', authLimiter, validate(googleAuthSchema), userAuthController.googleAuth);

// Authenticated User Context & Workspaces
router.get('/workspaces', auth, userAuthController.getWorkspaces);
router.post('/switch-workspace', auth, validate(switchWorkspaceSchema), userAuthController.switchWorkspace);
router.post('/workspace/link-gstin', auth, validate(linkGstinSchema), userAuthController.linkGstin);
router.post('/workspace/create', auth, userAuthController.createWorkspace);
router.put('/workspace', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.updateWorkspace);
router.put('/workspace/:id', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.updateWorkspace);
router.post('/workspace/switch-role', auth, validate(switchRoleSchema), userAuthController.switchRole);

// Current Session Profile & Chrome Extension Pairing
router.get('/me', auth, userAuthController.getMe);
router.post('/extension-token', auth, userAuthController.getExtensionToken);
router.post('/extension-portal-cookies', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.syncExtensionPortalCookies);
router.post('/portal-login/warmup', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.warmupPortalLogin);
router.post('/portal-login/start', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.startPortalLogin);
router.post('/portal-login/refresh-captcha', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.refreshPortalLoginCaptcha);
router.post('/portal-login/submit', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.submitPortalLogin);
router.post('/portal-login/cancel', auth, workspaceRole('OWNER', 'ADMIN', 'CA'), userAuthController.cancelPortalLogin);

router.post('/logout', auth, authController.logout);


module.exports = router;
