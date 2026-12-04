import jwt from "jsonwebtoken";
import User from "../models/user.model.js";
import { redisClient, isRedisAvailable } from "../lib/redis.js";
import securityService from "../services/security.service.js";
import { getRealId } from "../lib/obfuscation.js";
import Nexus from "../models/nexus.model.js";

// In-memory rate limiting fallback
const memRateLimit = new Map();

// Rate limit settings
const SOCKET_RATE_LIMIT = 50;
const SOCKET_RATE_WINDOW = 10000; // 10s

let ioInstance;

export const initializeSocketIO = (io) => {
  ioInstance = io;

  // Use a strictly focused middleware for authentication
  io.use(async (socket, next) => {
    try {
      // 1. Risk Evaluation via Security Service
      const ip = socket.handshake.address || socket.handshake.headers["x-forwarded-for"] || "unknown";
      const userAgent = socket.handshake.headers["user-agent"] || "unknown";
      const isBlocked = await securityService.isIpBlocked(ip);
      
      if (isBlocked) {
        return next(new Error("Security Policy: Your connection is restricted"));
      }

      const riskScore = securityService.evaluateRisk(ip, userAgent);
      if (riskScore >= 90) {
        await securityService.blockIp(ip, "Socket level threat detected", 60);
        return next(new Error("Security Policy: Critical risk factor detected"));
      }

      // 2. Auth Negotiation
      let token = socket.handshake.auth?.token;

      if (token === "null" || token === "undefined" || token === "") {
        token = null;
      }

      // Check for regular user jwt cookie if no auth token or auth header
      if (!token && socket.handshake.headers.cookie) {
        const cookies = socket.handshake.headers.cookie.split(";");
        const jwtCookie = cookies.find((c) => c.trim().startsWith("jwt="));
        if (jwtCookie) {
          token = jwtCookie.split("=")[1];
        }
      }

      if (!token) {
        const tetherId = socket.handshake.auth?.tetherId;
        if (tetherId) {
          socket.tetherId = tetherId;
          return next();
        }
        return next(new Error("Access Denied: No identity established"));
      }

      // 3. Token Verification (fail-closed)
      if (!process.env.JWT_SECRET) {
        throw new Error("JWT_SECRET environment variable is missing");
      }
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      // Resolve real ID if it was obfuscated at the client layer
      const realUserId = getRealId(decoded.userId);
      const user = await User.findById(realUserId).select("-password");

      if (!user) {
        return next(new Error("Identity Mismatch: User record purged or invalid"));
      }

      // Attach context
      socket.userId = user._id.toString();
      socket.user = user;
      socket.riskScore = riskScore;
      socket.fingerprint = securityService.generateFingerprint(socket.handshake);

      // Log success at high security level
      if (riskScore > 50) {
        await securityService.logAuditEvent(socket.userId, "SOCKET_AUTH_HIGH_RISK", socket.handshake, { riskScore }, riskScore);
      }

      next();
    } catch (error) {
      console.error("Orbit Secure Handshake Failed:", error.message);
      if (error.name === "TokenExpiredError") {
        return next(new Error("Orbit Shield: Token expired"));
      }
      next(new Error("Orbit Shield: Authentication rejected"));
    }
  });

  io.on("connection", async (socket) => {
    console.log(`User connected: ${socket.userId || 'Guest(Tether)'}`);
    
    if (socket.userId && isRedisAvailable) {
      const queueKey = `offline_queue:${socket.userId}`;
      let queuedMessageStr = await redisClient.rpop(queueKey);
      while (queuedMessageStr) {
        try {
          const msg = JSON.parse(queuedMessageStr);
          const event = msg._event || "newMessage";
          delete msg._event;
          socket.emit(event, msg);
        } catch (e) {
          console.error("Failed to parse queued message", e);
          // Re-queue the message if parsing fails
          try {
            await redisClient.lpush(queueKey, queuedMessageStr);
          } catch (requeueErr) {
            console.error("Failed to re-queue message:", requeueErr);
          }
        }
        queuedMessageStr = await redisClient.rpop(queueKey);
      }
    }
    
    if (socket.tetherId) {
      socket.join(socket.tetherId);
      console.log(`Socket joined tether room: ${socket.tetherId}`);
    }

    // Middleware for individual socket events (Distributed Rate Limiting)
    socket.use(async ([event, ...args], next) => {
      const clientKey = socket.userId || socket.id;
      const rateLimitKey = `rateLimiter:socket:${clientKey}`;

      try {
        if (isRedisAvailable) {
          const count = await redisClient.incr(rateLimitKey);
          if (count === 1) {
            await redisClient.pexpire(rateLimitKey, SOCKET_RATE_WINDOW);
          }

          if (count > SOCKET_RATE_LIMIT) {
            console.warn(`Disconnecting abusive socket: ${clientKey}`);
            socket.disconnect(true);
            return next(new Error("Rate limit exceeded"));
          }
          next();
        } else {
          // In-memory fallback
          const now = Date.now();
          const record = memRateLimit.get(clientKey) || { count: 0, windowStart: now };

          if (now - record.windowStart > SOCKET_RATE_WINDOW) {
            record.count = 1;
            record.windowStart = now;
          } else {
            record.count++;
          }

          memRateLimit.set(clientKey, record);

          if (record.count > SOCKET_RATE_LIMIT) {
            console.warn(`Disconnecting abusive socket (mem): ${clientKey}`);
            socket.disconnect(true);
            return next(new Error("Rate limit exceeded"));
          }
          next();
        }
      } catch (err) {
        console.error("Rate limit error:", err);
        next();
      }
    });

    // Immediate join to personal room
    socket.join(socket.userId);

    // Join all nexus rooms for this user immediately upon connection
    const nexuses = await Nexus.find({ members: socket.userId }).lean();
    for (const n of nexuses) {
      socket.join(n._id.toString());
    }

    socket.on("joinNexusRoom", async (nexusId) => {
      try {
        const realNexusId = getRealId(nexusId);
        const nexus = await Nexus.findById(realNexusId);
        if (nexus && nexus.members.some(m => m.toString() === socket.userId)) {
          socket.join(realNexusId.toString());
        } else {
          console.warn(`[Socket Security] User ${socket.userId} tried to join Nexus room ${nexusId} without membership.`);
        }
      } catch (e) {
        console.error("joinNexusRoom error:", e);
      }
    });

    socket.on("request-sender-key-distribution", async ({ nexusId, targetUserId }) => {
      try {
        const realNexusId = getRealId(nexusId);
        const nexus = await Nexus.findById(realNexusId);
        if (!nexus || !nexus.members.some(m => m.toString() === socket.userId)) {
          console.warn(`[Socket] Non-member ${socket.userId} tried to request sender key for ${realNexusId}`);
          return;
        }
        const realTargetUserId = getRealId(targetUserId);
        if (!realTargetUserId || !nexus.members.some(m => m.toString() === realTargetUserId.toString())) {
          return;
        }
        emitToUser(realTargetUserId, "sender-key-distribution-requested", { nexusId });
      } catch (e) {
        console.error("[Socket] sender-key-distribution error:", e);
      }
    });

    // ── Vault Sync Events ───────────────────────────────────────────────────
    // Notify all other devices owned by this user that the vault has been updated.
    socket.on("vault:updated", async (payload) => {
      try {
        if (!socket.userId) return;
        const { epoch, counter, manifestHash, deviceId } = payload || {};
        if (typeof epoch !== "number" || typeof counter !== "number") return;

        // Broadcast to all sockets in this user's personal room EXCEPT the sender
        socket.to(socket.userId).emit("vault:sync-available", {
          epoch,
          counter,
          manifestHash,
          fromDeviceId: deviceId || "unknown",
          ts: Date.now(),
        });
      } catch (e) {
        console.error("[Socket Vault] vault:updated error:", e.message);
      }
    });

    // A device requests a vault re-sync (e.g., after coming online stale).
    socket.on("vault:request-sync", async () => {
      try {
        if (!socket.userId) return;
        // Notify other devices to push the latest vault state
        socket.to(socket.userId).emit("vault:sync-requested", {
          requestingDeviceId: socket.handshake.auth?.deviceId || "unknown",
          ts: Date.now(),
        });
      } catch (e) {
        console.error("[Socket Vault] vault:request-sync error:", e.message);
      }
    });

    // Encrypted vault blob transfer during QR device linking.
    // The trusted device sends the encrypted blob; the new device receives it.
    socket.on("vault:link-transfer", async ({ targetDeviceId, encryptedBlob }) => {
      try {
        if (!socket.userId) return;
        if (!targetDeviceId || !encryptedBlob) return;

        // Route to all sockets of this user — the target device filters by its own deviceId
        socket.to(socket.userId).emit("vault:link-received", {
          fromDeviceId: socket.handshake.auth?.deviceId || "unknown",
          encryptedBlob,
          ts: Date.now(),
        });
      } catch (e) {
        console.error("[Socket Vault] vault:link-transfer error:", e.message);
      }
    });

    socket.on("leaveNexusRoom", async (nexusId) => {
      try {
        const realNexusId = getRealId(nexusId);
        const nexus = await Nexus.findById(realNexusId);
        if (nexus && nexus.members.some(m => m.toString() === socket.userId)) {
          socket.leave(realNexusId.toString());
        } else {
          console.warn(`[Socket Security] User ${socket.userId} tried to leave Nexus room ${nexusId} without membership.`);
        }
      } catch (e) {
        console.error("leaveNexusRoom error:", e);
      }
    });

    socket.on("disconnect", (reason) => {
      console.log(`User disconnected: ${socket.userId || "Guest(Tether)"} | ${reason}`);
    });
  });
};

export const emitToUser = async (userId, event, data) => {
  if (!ioInstance) return;
  const userIdStr = userId.toString();
  
  // 1. Emit IMMEDIATELY (non-blocking)
  // This pushes the packet into the polling buffer without waiting for any checks.
  ioInstance.to(userIdStr).emit(event, data);

  let delivered = false;
  try {
    // 2. In parallel, check if the user is actually connected to decide on queuing
    const sockets = await ioInstance.in(userIdStr).fetchSockets();
    if (sockets && sockets.length > 0) {
      delivered = true;
    }
  } catch (e) {
    // If the check fails, we assume non-delivery to be safe (will be deduplicated on client anyway)
    console.debug(`[Socket] Snappy delivery check failed for ${userIdStr}`);
  }

  // If no real-time delivery was acknowledged, and Redis is available, queue it
  if (!delivered && isRedisAvailable) {
    try {
      await redisClient.lpush(`offline_queue:${userIdStr}`, JSON.stringify({ ...data, _event: event }));
      console.debug(`[Socket] Message queued for offline user: ${userIdStr}`);
    } catch (e) {
      console.error("Reliable emit queuing error:", e);
    }
  }
};

// Cache for Nexus memberships to avoid DB hit on every message
// Key: nexusId, Value: { members: string[], expires: number }
const nexusMembersCache = new Map();
const NEXUS_CACHE_TTL = 30000; // 30 seconds

export const emitToNexus = async (nexusId, event, data) => {
  if (!ioInstance) return;
  const nexusIdStr = nexusId.toString();
  
  // 1. Broadcast IMMEDIATELY to all online/active members in the room
  ioInstance.to(nexusIdStr).emit(event, data);

  // 2. Queue for offline members in Redis if it's a critical message and Redis is available
  if (event === "newNexusMessage" && isRedisAvailable) {
    try {
      let members = null;
      const cached = nexusMembersCache.get(nexusIdStr);
      
      if (cached && cached.expires > Date.now()) {
        members = cached.members;
      } else {
        const nexus = await Nexus.findById(nexusIdStr).select("members").lean();
        if (nexus && nexus.members) {
          members = nexus.members.map(m => m.toString());
          nexusMembersCache.set(nexusIdStr, {
            members,
            expires: Date.now() + NEXUS_CACHE_TTL
          });
        }
      }

      if (members && members.length > 0) {
        // Check connected sockets per member room (no global online directory)
        const offlineChecks = await Promise.all(
          members.map(async (memberId) => {
            const sockets = await ioInstance.in(memberId).fetchSockets();
            return sockets.length === 0 ? memberId : null;
          })
        );
        const offlineMembers = offlineChecks.filter(Boolean);
        
        if (offlineMembers.length > 0) {
          const pipeline = redisClient.pipeline();
          for (const memberId of offlineMembers) {
            pipeline.lpush(`offline_queue:${memberId}`, JSON.stringify({ ...data, _event: event }));
          }
          await pipeline.exec();
          console.debug(`[Socket] Nexus message queued via pipeline for ${offlineMembers.length} offline users`);
        }
      }
    } catch (e) {
      console.error("[Socket] Reliable Nexus offline queue emit failed:", e.message);
    }
  }
};

export const getIO = () => {
  if (!ioInstance) throw new Error("Socket.IO not initialized");
  return ioInstance;
};
