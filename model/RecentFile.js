import mongoose from "mongoose";

export default class RecentFile {
    constructor() {
        this._id;
        this.userId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_customerdetails', required: true };
        this.fileId = { type: mongoose.Schema.Types.ObjectId, ref: 'tblcloud_files', required: true };
        this.openedAt = { type: Date, default: Date.now };
    }

    compoundIndex() {
        return [{ userId: 1, fileId: 1 }];
    }
}
