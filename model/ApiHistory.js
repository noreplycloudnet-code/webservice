import mongoose from "mongoose";

export default class ApiHistory {
    constructor() {
        this.apiName = { type: String, required: true };
        this.requestType = { type: String, required: true }; // e.g., 'TelegramAuth'
        this.endpoint = { type: String, required: true };
        this.userid = { type: mongoose.Schema.Types.ObjectId, required: true };
        this.telegramUserId = { type: String, default: null };
        this.phoneNumber = { type: String, default: null }; // Masked where appropriate
        this.requestPayload = { type: Object, default: {} };
        this.responsePayload = { type: Object, default: {} };
        this.success = { type: Boolean, required: true };
        this.errorCode = { type: String, default: null };
        this.errorMessage = { type: String, default: null };
        this.executionTimeMs = { type: Number, required: true };
        this.ipAddress = { type: String, default: null };
        this.userAgent = { type: String, default: null };
        this.timestamp = { type: Date, default: Date.now };
    }
}
