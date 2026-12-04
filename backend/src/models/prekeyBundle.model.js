import mongoose from "mongoose";

/**
 * Prekey Bundle Schema
 *
 * Stores per-user X3DH prekey material (public keys only).
 * Private keys NEVER reach the server — only the client holds them.
 *
 * Structure mirrors the Signal prekey bundle format:
 *   - identityKey:    Long-term ECDH public key (same as user.publicKey)
 *   - signingKey:     Long-term ECDSA public key (for SPK signature verification)
 *   - signedPrekey:   Medium-term ECDH public key (rotated ~weekly)
 *   - spkSignature:   ECDSA signature of signedPrekey by signingKey
 *   - oneTimePrekeys: Array of single-use ECDH public keys (consumed on handshake)
 */
const prekeyBundleSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },
    // Long-term ECDH identity key (matches user.publicKey for backward compat)
    identityKey: {
      type: String,
      required: true,
    },
    // Long-term ECDSA signing key (used to verify SPK signature)
    signingKey: {
      type: String,
      required: true,
    },
    // Medium-term signed prekey
    signedPrekey: {
      type: String,
      required: true,
    },
    spkSignature: {
      type: String,
      required: true,
    },
    spkCreatedAt: {
      type: Date,
      default: Date.now,
    },
    // One-time prekeys (each is single-use)
    oneTimePrekeys: [
      {
        id:        { type: String, required: true },
        publicKey: { type: String, required: true },
      },
    ],
  },
  { timestamps: true }
);

// Index for OPK lookup by id
prekeyBundleSchema.index({ userId: 1, "oneTimePrekeys.id": 1 });

const PrekeyBundle = mongoose.model("PrekeyBundle", prekeyBundleSchema);
export default PrekeyBundle;
