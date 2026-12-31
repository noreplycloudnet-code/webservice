import mongoose from "mongoose";

export default class Folder {
    constructor() {
        this._id;
        this.name = { type: String, required: true };
        this.parentFolderId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_folders', default: null };
        this.userId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_customerdetails', required: true };
        this.isDeleted = { type: Number, default: 0 }; 
        this.deletedAt = { type: Date, default: null };
        this.isStarred = { type: Number, default: 0 };
        this.color = { type: String, default: null };
        this.isPinned = { type: Number, default: 0 };
    }
}
