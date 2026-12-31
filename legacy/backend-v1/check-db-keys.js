import mongoose from "mongoose";
import dotenv from "dotenv";
import User from "./src/models/user.model.js";
import PrekeyBundle from "./src/models/prekeyBundle.model.js";

dotenv.config();

const main = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log("Connected to MongoDB!");

  console.log("\n=== USERS ===");
  const users = await User.find({}, "username email").lean();
  for (const u of users) {
    console.log(`User: ${u.username} | ID: ${u._id}`);
  }

  console.log("\n=== PREKEY BUNDLES ===");
  const bundles = await PrekeyBundle.find({}, "userId oneTimePrekeys").lean();
  for (const b of bundles) {
    const user = users.find(u => u._id.toString() === b.userId.toString())?.username || b.userId;
    console.log(`User: ${user} | OPK Count: ${b.oneTimePrekeys?.length || 0}`);
  }

  await mongoose.disconnect();
};

main();
