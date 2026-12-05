import mongoose from "mongoose";
import dotenv from "dotenv";
import Message from "./src/models/message.model.js";

dotenv.config();

const main = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log("Connected to MongoDB!");

    // Delete all messages
    const msgResult = await Message.deleteMany({});
    console.log(`Successfully deleted ${msgResult.deletedCount} message(s) from database.`);

    console.log("\nOrbit has been cleared of all messages!");
  } catch (error) {
    console.error("Error clearing messages:", error);
  } finally {
    await mongoose.disconnect();
  }
};

main();
