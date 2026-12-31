export default class Tokenexpiry {
    constructor() {
        this.token = { type: String, required: true };
        this.uid = { type: String, required: true };
        this.unqkey = { type: String, required: true };
        this.isvalid = { type: Number, default: 1 };
        this.iss = { type: String, required: false };
        this.ip = { type: String, required: false };
        this.aud = { type: String, required: false };
        this.logindate = { type: String, required: false };
        this.logintimestamp = { type: Number, required: false };
        this.useragent = { type: String, required: false };
        this.entry_date = { type: String, required: false };
        this.exp = { type: String, required: false };
        this.rememberMe = { type: Boolean, default: false };
        this.last_activity = { type: Number, default: Date.now };
    }
}
