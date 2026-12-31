import mongoose from "mongoose";

export default class UploadSession {
    constructor() {
        this.uploadId = { type: String, required: true };
        this.userid = { type: String, required: true };
        this.effectiveOwnerId = { type: String, required: true };
        this.parentFolderId = { type: String, default: null };
        this.name = { type: String, required: true };
        this.mimetype = { type: String, default: "application/octet-stream" };
        this.size = { type: Number, required: true };
        this.isSplit = { type: Boolean, default: false };
        this.totalParts = { type: Number, default: 1 };
        this.parts = { type: Array, default: [] };
        this.uploadedBytes = { type: Number, default: 0 };
        this.canceled = { type: Boolean, default: false };
        this.lastActivity = { type: Date, default: Date.now };
    }
}
