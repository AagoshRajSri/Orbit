import express from "express";
import { loginLimiter, signupLimiter, apiLimiter } from "../middleware/rate-limit.middleware.js";
import {
  login,
  logout,
  signup,
  updateProfile,
  deleteAccount,
  checkAuth,
  constellationChallenge,
  constellationSignup,
  constellationLogin,
  updatePublicKey,
  getSessions,
  revokeSession,
  getSecurityLogs,
} from "../controllers/auth.controller.js";
import { protectRoute } from "../middleware/auth.middleware.js";
import { validateRequestBody } from "../middleware/validation.middleware.js";
import {
  constellationSignupSchema,
  constellationLoginSchema,
} from "../schemas/constellation.schemas.js";
import { refreshAccessToken } from "../lib/utils.js";

const router = express.Router();



// Basic Auth
router.post("/signup", signupLimiter, signup);
router.post("/login", loginLimiter, login);
router.post("/logout", logout);
router.post("/refresh", refreshAccessToken);

// Account & Sessions
router.put("/update-profile", protectRoute, updateProfile);
router.put("/update-public-key", protectRoute, updatePublicKey);
router.delete("/delete-account", protectRoute, deleteAccount);
router.get("/check", protectRoute, checkAuth);
router.get("/sessions", protectRoute, getSessions);
router.delete("/sessions/:sessionId", protectRoute, revokeSession);
router.get("/security-logs", protectRoute, getSecurityLogs);

// Constellation Auth
router.get("/constellation/challenge", apiLimiter, constellationChallenge);
router.post(
  "/constellation/signup",
  signupLimiter,
  validateRequestBody(constellationSignupSchema),
  constellationSignup
);
router.post(
  "/constellation/login",
  loginLimiter,
  validateRequestBody(constellationLoginSchema),
  constellationLogin
);

export default router;
