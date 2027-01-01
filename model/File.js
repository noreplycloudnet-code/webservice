import mongoose from "mongoose";

export default class File {
    constructor() {
        this._id;
        this.name = { type: String, required: true };
        this.originalName = { type: String, required: true };
        this.mimetype = { type: String, required: true };
        this.size = { type: Number, required: true };
        this.url = { type: String, required: true };
        this.parentFolderId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_folders', default: null };
        this.userId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_customerdetails', required: true };
        this.isDeleted = { type: Number, default: 0 }; 
        this.deletedAt = { type: Date, default: null };
        this.isStarred = { type: Number, default: 0 };
        this.telegramMessageId = { type: Number, default: null };
        this.isSplit = { type: Boolean, default: false };
        this.totalParts = { type: Number, default: 1 };
        this.parts = { type: Array, default: [] };
        this.isHidden = { type: Number, default: 0 };
        this.hiddenAt = { type: Date, default: null };
    }
}
