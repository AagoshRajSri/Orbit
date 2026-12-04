import Message from "../models/message.model.js";
import { getIO, emitToUser } from "../socket/socket.js";
import { z } from "zod";

export const messageSchema = z
  .object({
    v: z.literal(3),
    ciphertext: z.string().min(1).max(65536),
    dh: z.string().min(1).max(512),
    n: z.number().int().min(0).max(1_000_000_000),
    pn: z.number().int().min(0).max(1_000_000_000),
    iv: z.string().min(1).max(64),
    idempotencyKey: z.string().min(1).max(128).optional(),
    x3dh: z
      .object({
        identityKey: z.string().min(1).max(512),
        ephemeralKey: z.string().min(1).max(512),
        opkId: z.string().min(1).max(128).nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const getMessage = async (req, res) => {
  try {
    const { id: userToChatId } = req.params;
    const { cursor, limit = 50 } = req.query;
    const myId = req.user._id;

    const parsedLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 100);

    const query = {
      $or: [
        { senderId: myId, receiverId: userToChatId },
        { senderId: userToChatId, receiverId: myId },
      ],
    };

    if (cursor) {
      query._id = { $lt: cursor };
    }

    // Fetch chronologically backwards, then reverse for the client
    let messages = await Message.find(query)
      .sort({ _id: -1 })
      .limit(parsedLimit)
      .populate("senderId", "username profilePic")
      .populate("receiverId", "username profilePic")
      .maxTimeMS(5000) // FIX 17: Prevent thread stall
      .lean();

    messages = messages.reverse();

    res.status(200).json(messages);
  } catch (error) {
    console.error("error in getMessages controller: ", error.message);
    res.status(500).json({
      success: false,
      error: { code: "SERVER_ERROR", message: "Internal server error" },
    });
  }
};


export const sendMessage = async (req, res) => {
  try {
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid input data",
          details: parsed.error.issues.map(e => ({ field: e.path.join("."), message: e.message })),
        },
      });
    }

    const { idempotencyKey, v, ciphertext, dh, n, pn, iv, x3dh } = parsed.data;

    const { id: receiverId } = req.params;
    const senderId = req.user._id;

    // Idempotency check: if we already saved this message, return it immediately
    if (idempotencyKey) {
      const existing = await Message.findOne({ idempotencyKey, senderId })
        .populate("senderId", "username profilePic")
        .populate("receiverId", "username profilePic")
        .lean();
      
      if (existing) {
        // Re-emit for reliability: ensure receiver gets it even if first emit failed
        try {
          await emitToUser(senderId, "newMessage", existing);
          await emitToUser(receiverId, "newMessage", existing);
        } catch (e) {
          console.warn("Socket.IO replay emission failed:", e.message);
        }
        return res.status(200).json(existing);
      }
    }

    const newMessage = new Message({
      senderId,
      receiverId,
      idempotencyKey,
      v,
      ciphertext,
      dh,
      n,
      pn,
      iv,
      x3dh,
    });

    await newMessage.save();

    const populatedMessage = {
      ...newMessage.toObject(),
      _id: newMessage._id.toString(),
      senderId: {
        _id: req.user._id.toString(),
        username: req.user.username,
        profilePic: req.user.profilePic,
      },
      receiverId: {
        _id: receiverId.toString(),
      },
      createdAt: newMessage.createdAt.toISOString(),
      updatedAt: newMessage.updatedAt.toISOString()
    };

    // Emit socket event for real-time messaging
    try {
      await emitToUser(senderId, "newMessage", populatedMessage);
      await emitToUser(receiverId, "newMessage", populatedMessage);
    } catch (socketError) {
      console.warn("Socket.IO emission failed:", socketError.message);
    }

    res.status(201).json(populatedMessage);
  } catch (error) {
    console.error("error in sendMessage controller: ", error.message);
    res.status(500).json({
      success: false,
      error: { code: "SERVER_ERROR", message: "Internal server error" },
    });
  }
};

export const deleteMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const userId = req.user._id;

    const message = await Message.findById(messageId);
    if (!message) {
      return res.status(404).json({ success: false, error: { code: "NOT_FOUND", message: "Message not found" } });
    }

    if (message.senderId.toString() !== userId.toString()) {
      return res.status(403).json({ success: false, error: { code: "FORBIDDEN", message: "Unauthorized" } });
    }

    await Message.findByIdAndDelete(messageId);

    // Emit deletion event via socket
    try {
      const io = getIO();
      if (message.receiverId) {
        io.to(userId.toString())
          .to(message.receiverId.toString())
          .emit("messageDeleted", { messageId });
      } else {
        io.to(message.nexusId.toString()).emit("messageDeleted", { messageId });
      }
    } catch (socketErr) {
      console.warn("[Message Delete] Socket emission failed:", socketErr.message);
    }

    res.status(200).json({ success: true, message: "Message deleted successfully" });
  } catch (error) {
    console.error("error in deleteMessage controller: ", error.message);
    res.status(500).json({
      success: false,
      error: { code: "SERVER_ERROR", message: "Internal server error" },
    });
  }
};
