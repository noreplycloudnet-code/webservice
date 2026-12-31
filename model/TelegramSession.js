import mongoose from "mongoose";

export default class TelegramSession {
    constructor() {
        this.userid = { type: mongoose.Schema.Types.ObjectId, required: true };
        this.phoneNumber = { type: String, required: true };
        this.sessionString = { type: String, required: true }; // Encrypted string
        this.telegramUserId = { type: String, default: null };
        this.status = { type: Number, default: 1 }; // 1: Active, 0: Inactive
        this.lastLogin = { type: Date, default: Date.now };
    }
}
