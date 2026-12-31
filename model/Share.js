import mongoose from "mongoose";

export default class Share {
    constructor() {
        this._id;
        this.itemId = { type: mongoose.Schema.Types.ObjectId, required: true };
        this.itemType = { type: String, enum: ['folder', 'file'], required: true };
        this.ownerId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_customerdetails', required: true };
        this.sharedWithUserId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_customerdetails', required: true };
        this.sharedWithNumber = { type: String, required: true };
        this.permission = { type: String, default: 'view' };
        this.canView = { type: Boolean, default: true };
        this.canDownload = { type: Boolean, default: true };
        this.canUpload = { type: Boolean, default: false };
        this.createdAt = { type: Date, default: Date.now };
    }
}
