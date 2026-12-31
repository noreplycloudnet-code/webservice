export default class FailMailRecord {
    constructor() {
        this.name = { type: String, required: false };
        this.email = { type: String, required: false };
        this.mobileno = { type: String, required: false };
        this.template = { type: String, required: false };
        this.status = { type: Number, default: 0 };
        this.timestamp = { type: Number, required: false };
    }
}
