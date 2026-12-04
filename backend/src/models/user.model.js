import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, index: true },
    orbitId: { type: String, unique: true, index: true },
    orbitTag: { type: String, required: true },
    normalizedHandle: { type: String, required: true, unique: true, index: true },
    email: { type: String, required: true, unique: true, index: true },
    recoveryPassphraseHash: { type: String, default: null },
    password: { type: String, required: true, minlength: 8 },
    profilePic: { type: String, default: "" },
    bio: { type: String, default: "", maxlength: 500 },
    publicKey: { type: String, default: "" }, // For E2E encryption
    // TODO: zero writers remain for isLocked after admin removal; delete in Commit 9 unless re-wired to abuse controls.
    isLocked: { type: Boolean, default: false },
    renameHistory: [
      {
        oldHandle: { type: String, required: true },
        changedAt: { type: Date, default: Date.now }
      }
    ],
    verificationMetadata: {
      isVerified: { type: Boolean, default: false },
      badgeClass: { type: String, default: "standard" }, // 'standard', 'staff', 'vip'
      verifiedAt: { type: Date, default: null }
    },
    similarityMetadata: {
      similarityFlag: { type: Boolean, default: false },
      similarityScore: { type: Number, default: 0 },
      similarTo: { type: String, default: "" }
    }
  },
  { timestamps: true },
);

userSchema.index({ createdAt: -1 });

const User = mongoose.model("User", userSchema);
export default User;
