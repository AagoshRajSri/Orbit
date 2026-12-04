import express from "express";
import { loginLimiter, signupLimiter } from "../middleware/rate-limit.middleware.js";
import {
  login,
  logout,
  signup,
  updateProfile,
  deleteAccount,
  checkAuth,
  updatePublicKey,
  getSessions,
  revokeSession,
  getSecurityLogs,
} from "../controllers/auth.controller.js";
import { protectRoute } from "../middleware/auth.middleware.js";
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

export default router;
