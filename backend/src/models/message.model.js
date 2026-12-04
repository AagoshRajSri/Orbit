import mongoose from "mongoose";

const messageSchema = new mongoose.Schema(
  {
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    receiverId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: function() { return !this.nexusId; },
      index: true,
    },
    nexusId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Nexus",
      required: function() { return !this.receiverId; },
      index: true,
    },
    // ── Protocol version (3 = Double Ratchet DM, 4 = Sender Key Nexus) ─────────
    v: {
      type: Number,
      required: true,
      enum: [3, 4],
    },
    // ── v3: Double Ratchet & v4: Sender Key envelope fields ────────────────────
    ciphertext: {
      type: String,
      required: true,
    },
    dh: {
      type: String, // Sender's current ratchet DH public key (base64 SPKI, v3)
    },
    n: {
      type: Number, // Message number in current sending chain
      required: true,
    },
    pn: {
      type: Number, // Number of messages in previous sending chain (v3)
    },
    iv: {
      type: String,
      required: true,
    },
    // v4 Nexus Sender Key — ECDSA signature over "<n>:<ciphertext>"
    sig: {
      type: String,
    },
    x3dh: {
      identityKey:  { type: String }, // Sender's long-term IK (base64)
      ephemeralKey: { type: String }, // Sender's ephemeral EK (base64)
      opkId:        { type: String }, // ID of consumed one-time prekey (or null)
    },
    idempotencyKey: {
      type: String,
      sparse: true,
      index: true,
      unique: true,
    },
    deliveredAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Compound index for message history performance
messageSchema.index({ senderId: 1, receiverId: 1, createdAt: -1 });
messageSchema.index({ nexusId: 1, createdAt: -1 });

const Message = mongoose.model("Message", messageSchema);
export default Message;
