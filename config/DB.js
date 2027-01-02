import _mongoose from "mongoose";
import dotenv1 from "dotenv";
import jwt from "jsonwebtoken";
import { Config, Methods, MainDB } from "./Init.js";
import _CustomerDetails from "../model/CustomerDetails/CustomerDetails.js";
import { google } from "googleapis";
import nodemailer from "nodemailer";
import fs from "fs";
import _ from 'lodash';
import _FireBaseToken from "../model/FireBaseToken.js"
import firebaseAdminobj from "../config/firebase.js";
import _Tokenexpiry from "../model/Tokenexpiry.js";
import _FailMailRecord from "../model/FailMailRecord.js";

var privateKEY = fs.readFileSync("./config/private.key", "utf8");
var publicKEY = fs.readFileSync("./config/public.key", "utf8");

dotenv1.config({ path: ".env" });

var _URL
var _RequestBody
var _RequestHeaders
var _IpAddress

class DB {
        constructor() {
                var DBName;
                var DBUser;
                var DBHost;
                var DBPass;
                var DBPort;
                var DBConn;
                var DBType;
                var mongoose;

                this.DBType = "MONGODB";
                this.DBName = process.env.MONGODB_DBNAME;
                this.DBHost = process.env.MONGODB_HOST;
                this.DBPort = process.env.MONGODB_PORT;
                this.DBUser = process.env.MONGODB_USER;
                this.DBPass = process.env.MONGODB_PASS;
        }

        Connect() {
                // const errmsg = Config.errmsg
                try {
                        let check = _mongoose.connections.map(function (s) {
                                return s.name;
                        }).includes(this.DBName);

                        if (this.DBType == "MONGODB" && this.DBName && this.DBHost && !check) {
                                const connectDB = async () => {
                                        try {
                                                // Bypass Node.js SRV DNS resolution bug on Windows by using the direct seedlist hosts
                                                // let connectionstring = `mongodb://${this.DBUser}:${this.DBPass}@ac-l6dtefq-shard-00-00.olhncfc.mongodb.net:27017,ac-l6dtefq-shard-00-01.olhncfc.mongodb.net:27017,ac-l6dtefq-shard-00-02.olhncfc.mongodb.net:27017/${this.DBName}?ssl=true&replicaSet=atlas-pi29yd-shard-0&authSource=admin&retryWrites=true&w=majority&appName=Cloudnet`;
                                                let connectionstring = Config.MONGODB_URI;

                                                console.log("🚀 ~ DB.js:58 ~ DB ~ connectDB ~ dbName>>", this.DBName || 'cloudnet');
                                                this.mongoose = _mongoose.createConnection(connectionstring, {
                                                        dbName: this.DBName || 'cloudnet',
                                                        retryWrites: true,
                                                        readPreference: "nearest"
                                                });
                                                this.mongoose.set("runValidators", true);

                                                console.log("CONNECTION COUNT: " + _mongoose.connections.length + "  MONGODB CONNECTED TO: " + this.DBName);
                                        } catch (err) {
                                                console.log("Failed to connect to MongoDB", err);
                                        }
                                };
                                connectDB();
                        }
                } catch (e) {
                        console.log(e);
                }
        }

        createmodel(collection, schema) {
                // Swap parameters if they're in wrong order (defensive programming)
                if (typeof collection === 'object' && typeof schema === 'string') {
                        [collection, schema] = [schema, collection];
                }


                try {
                        var Objres = {};
                        var ObjModel;

                        // Check if model already exists
                        if (this.mongoose.models[collection]) {
                                ObjModel = this.mongoose.models[collection];
                                Objres["objModel"] = ObjModel;
                                Objres["collection"] = collection;
                                return Objres;
                        }

                        // Extract compound index if it exists
                        const compoundIndex = typeof schema.compoundIndex === 'function'
                                ? schema.compoundIndex()
                                : [];

                        // Create schema - only once!
                        const mongooseSchema = new _mongoose.Schema(schema, {
                                timestamps: true
                        });

                        // Set auto-indexing
                        mongooseSchema.set("autoIndex", true);

                        // Add compound indexes
                        if (compoundIndex.length > 0) {
                                compoundIndex.forEach(element => {
                                        mongooseSchema.index(element, { unique: true });
                                });
                        }

                        // Create the model
                        ObjModel = this.mongoose.model(collection, mongooseSchema, collection);

                        Objres["objModel"] = ObjModel;
                        Objres["collection"] = collection;
                        return Objres;

                } catch (e) {
                        console.log(" ****************** Start Mongoose Model Error ************************** ");
                        console.log("DATABASE INFO", this.DBName, this.DBUser, this.DBHost, this.DBPass, this.DBPort, this.DBConn, this.DBType, this.mongoose);
                        console.log(e);
                        console.log(" ****************** End Mongoose Model Error ************************** ");

                        // Return error object instead of undefined
                        return {
                                objModel: null,
                                collection: collection,
                                error: e.message
                        };
                }
        }

        async puthistory(RequestBody, RequestHeaders, IpAddress, URL) {
                try {

                        if (this.DBType === "MONGODB") {

                                _RequestBody = RequestBody
                                _RequestHeaders = RequestHeaders
                                _IpAddress = IpAddress
                                // this._URL=URL
                                _URL = URL
                                var HistoryData = {}
                                HistoryData.ipaddress = IpAddress
                                HistoryData.platform = RequestHeaders['user-agent']
                                HistoryData.datetime = Methods.GetTimestamp()
                                HistoryData.body = RequestBody
                                HistoryData.headers = RequestHeaders
                                HistoryData.url = URL
                                // await this.executedata('i', new _History(), 'tblcloud_history', HistoryData, false)

                        }
                }
                catch (e) {
                        console.log(e)
                }
                /*-------------End History Table data insert ------------- */
        }

        async executedata(operation, SchemaClassObj, CollectionName, data, insertlog = true, dependency = []) // operation=i,u,d  ObjModel=table name    data=array of data  extra= extra id parameter with value, 
        {

                const ObjectId = _mongoose.Types.ObjectId

                var resp = {
                        'status': 400,
                        'message': Config.errmsg['dberror']
                }

                try {

                        const ObjModel = this.createmodel(CollectionName, SchemaClassObj)



                        if (this.DBType == 'MONGODB') {
                                if (operation == 'i') {
                                        var DataInsert = new ObjModel['objModel'](data)

                                        const err = DataInsert.validateSync()

                                        if (err) {
                                                throw err
                                        }
                                        else {
                                                resp.data = await DataInsert.save()
                                                resp.status = 200
                                                resp.message = Config.errmsg['insert']
                                        }
                                }
                                else if (operation == 'u') {
                                        const updateResp = await ObjModel['objModel'].findByIdAndUpdate(new ObjectId(data._id), data, { runValidators: true, new: true })
                                        resp.data = updateResp
                                        resp.status = 200
                                        resp.message = Config.errmsg['update']
                                }
                                else if (operation == 'd') {
                                        // check in dependancy variable 
                                        var check = null
                                        if (dependency.length) {
                                                for (var i = 0; i < dependency.length; i++) {
                                                        check = await dependency[i][0].findOne(dependency[i][1])
                                                        if (check) {
                                                                break
                                                        }
                                                }
                                        }
                                        if (!check) {
                                                var DataDelete = await ObjModel['objModel'].findByIdAndDelete(data)
                                                if (DataDelete == null) {
                                                        resp.status = 200
                                                        resp.message = Config.errmsg['notexist']
                                                }
                                                else {
                                                        resp.status = 200
                                                        resp.data = DataDelete
                                                        resp.message = Config.errmsg['delete']
                                                }
                                        }
                                        else {
                                                resp.status = 401
                                                resp.message = Config.errmsg['inuse']
                                        }
                                }
                        }
                }
                catch (err) {
                        resp.message = Config.errmsg['dberror'] + ' ' + err.toString()
                        resp.status = 400

                        // Duplicate Data Error
                        if (err.code === 11000) {
                                resp.message = `The ${Object.keys(err.keyValue).map(val => Config.uniquekeymsg[val]).toString()} is already exist in records.`
                                resp.status = 409
                        }
                        // Requiredfield Error
                        else if (err.name === 'ValidationError') {
                                resp.message = Object.values(err.errors).map(val => val.message).join(', ')
                                resp.status = 400
                        }
                }

                // if (insertlog == true) {
                //     this.insertlogdata(_RequestBody, _RequestHeaders, _IpAddress, _URL, CollectionName, operation, resp.status, resp.message)
                // }

                return resp
        }

        async InsertMany(CollectionName, SchemaClassObj, data) {
                var resp = {
                        'status': 400,
                        'message': Config.errmsg['dberror']
                }
                try {
                        if (this.DBType == 'MONGODB') {

                                const ObjSchemaModel = this.createmodel(CollectionName, SchemaClassObj)
                                const result = await ObjSchemaModel['objModel'].insertMany(data).catch(function (error) {
                                        console.log(error)      // Failure
                                });

                                resp.status = 200
                                resp.message = Config.errmsg['insert']
                        }

                }
                catch (err) {
                        console.log(err)
                        resp.message = Config.errmsg['dberror'] + ' ' + err.toString()
                        resp.status = 400

                        // Duplicate Data Error
                        if (err.code === 11000) {
                                resp.message = errmsg['isexist']
                                resp.status = 409
                        }

                        // Requiredfield Error
                        else if (err.name === 'ValidationError') {
                                resp.message = Object.values(err.errors).map(val => val.message).toString()
                                //resp.message=errmsg['required']
                                resp.status = 400
                        }
                }

                return resp
        }

        async insertlogdata(RequestBody, RequestHeaders, IpAddress, URL, tblname, operation, errorcode, errormsg) {
                try {
                        if (this.DBType === "MONGODB") {
                                // Page name from URL
                                var PageName = URL.split("/")

                                var page = PageName[PageName.length - 1]

                                var useragent = RequestHeaders['user-agent']

                                var LogDetails = {}
                                LogDetails.tblname = tblname
                                LogDetails.dataary = 'Body : ' + Methods.Jsontostring(RequestBody) + ' Headers : ' + Methods.Jsontostring(RequestHeaders)
                                LogDetails.operation = operation
                                LogDetails.errorcode = errorcode
                                LogDetails.errormsg = errormsg
                                LogDetails.pagename = page
                                LogDetails.platform = useragent
                                LogDetails.cmpname = 'Note Verse'
                                LogDetails.ipaddress = IpAddress
                                LogDetails.logdatetime = Methods.getdatetimestr()

                                var response = await this.executedata('i', new _Logdata(), 'tblcloud_log', LogDetails, false)
                        }
                }
                catch (e) {
                        console.log(e)
                }
        }

        async sendNotifications({ tousers, payload }) {
                const tokens = await this.getDeviceTokens({ userids: tousers })
                console.log('tokens :>> ', tokens)
                await this.InsertNotification(payload, tousers)
                await this.sendPushNotification(tokens, payload.title, payload.body, payload)
        }

        async InsertNotification(payload, tousers) {
                var notificationData = [];
                tousers.forEach(function (user) {
                        let insert = {
                                title: payload.title,
                                body: payload.body,
                                type: payload.type,
                                typeid: payload.typeid,
                                pagename: payload.pagename,
                                arguments: payload?.arguments ?? null,
                                receiverid: user,
                                status: 1,
                                time: new Date(),
                                sid: payload.sid ? payload.sid : "",
                                read: 0,
                                clickaction: payload.clickaction,
                                clickflag: payload.clickflag,
                                actionname: payload.actionname,
                                iconimage: payload.iconimage,
                                notificationcolor: payload.notificationcolor
                        };
                        notificationData.push(insert);
                });
                const resp = await this.InsertMany("tblcloud_notification", new _Notification(), notificationData);
                return resp;
        }

        async getDeviceTokens({ userids }) {
                if (!userids?.length) return []

                const pipeline = [
                        {
                                $match: {
                                        uid: { $in: userids }, // STRING MATCH
                                        isexpired: 0
                                }
                        },
                        {
                                $group: {
                                        _id: null,
                                        tokens: { $addToSet: "$token" }
                                }
                        }
                ]

                try {
                        const resp = await MainDB.getmenual(
                                "tblcloud_firebasetoken",
                                new _FireBaseToken(),
                                pipeline
                        )

                        return resp?.ResultData?.[0]?.tokens || []
                } catch (err) {
                        console.error("getDeviceTokens error:", err)
                        return []
                }
        }

        async sendPushNotification(tokens, title, body, data = {}) {
                try {
                        var result;
                        const chunks = _.chunk(tokens, 500);
                        const promise = chunks.map(async function (tokenchunk) {
                                const payload = {
                                        tokens: tokenchunk,
                                        title: title,
                                        body: body,
                                        data: data,
                                };
                                result = await firebaseAdminobj.sendMulticastNotification(payload);
                        });
                        await Promise.all(promise);
                        return result;
                } catch (e) {
                        console.log(e);
                }
        }

        async sendMail(emailfrom, emailto, templateid, subject = '', data = {}, files = '', bcc = '', cc = '', sendername = '', emailhostid = '', attachments = [], refdata = {}, tonames = [], igonreActiveAccount = false, inReplyTo = "", references = [], insertApprovalEmail = false, insertApprovalEmailData = {}) {
                try {
                        let requestedpersonid = "";

                        if (data?.requestedpersonid) {
                                requestedpersonid = data.requestedpersonid;
                                delete data.requestedpersonid;
                        }

                        if (!requestedpersonid && refdata?.recordinfo?.entryuid) {
                                requestedpersonid = refdata.recordinfo.entryuid;
                        }

                        let template;
                        let body;

                        template = templateid;
                        let tempbody = await Methods.getFileContent(template.body, 'utf8');
                        body = this.createBody(tempbody, data);

                        const emails = [];
                        emailto.forEach(id => emails.push(id));

                        console.log("🚀 ~ DB.js ~ sendMail ~ to>>", emails, "subject>>", subject || template.subject);

                        // Send via Gmail API (HTTPS) to bypass SMTP port restrictions
                        try {
                                const oAuth2Client = new google.auth.OAuth2(
                                        Config.gmail_client_id,
                                        Config.gmail_client_secret,
                                        "https://developers.google.com/oauthplayground"
                                );

                                oAuth2Client.setCredentials({ refresh_token: Config.gmail_refresh_token });
                                const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });

                                const mailOptions = {
                                        from: Config.mainmailid,
                                        replyTo: inReplyTo || Config.mainmailid,
                                        to: emails,
                                        subject: subject || template.subject,
                                        html: body,
                                        ...(bcc && { bcc }),
                                        ...(cc && { cc }),
                                        ...(attachments?.length && { attachments }),
                                };

                                // Compile email raw using nodemailer
                                const transporter = nodemailer.createTransport({ streamTransport: true, newline: 'windows', buffer: true });
                                const info = await transporter.sendMail(mailOptions);
                                const encodedMessage = info.message.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

                                const res = await gmail.users.messages.send({
                                        userId: 'me',
                                        requestBody: { raw: encodedMessage }
                                });

                                console.log("🚀 ~ DB.js ~ sendMail ~ SUCCESS ~ id>>", res.data.id);

                                if (insertApprovalEmail && Object.keys(insertApprovalEmailData).length > 0) {
                                        insertApprovalEmailData.message_id = res.data.id;
                                        await this.executedata("i", new _Email(), 'tblapprovalemails', insertApprovalEmailData);
                                }
                        } catch (mailErr) {
                                console.error("🚀 ~ DB.js ~ sendMail ~ FAILED >>", mailErr.message);

                                let newdata = {
                                        emailfrom: emailfrom,
                                        emailto: emailto,
                                        templateid: templateid,
                                        subject: subject || template.subject,
                                        data: data,
                                        body: body,
                                        files: files,
                                        bcc: bcc,
                                        cc: cc,
                                        sendername: sendername,
                                        emailhostid: emailhostid,
                                        attachments: attachments,
                                        refdata: refdata,
                                        toname: tonames,
                                };
                                await this.executedata('i', new _FailMailRecord(), 'tblfailmailrecord', newdata);
                        }

                } catch (e) {
                        console.error("sendMail error:", e);
                }
        }

        createBody(body, data) {
                let startIndex = 0
                let result = []
                for (let strchar = 0; strchar <= body.length; strchar++) {
                        if (body.charAt(strchar) === '#') {
                                startIndex = strchar
                        }
                        else if (body.charAt(strchar) === '?') {
                                result.push(body.substring(
                                        parseInt(startIndex),
                                        parseInt(strchar) + 1
                                ))
                        }
                }

                for (let i = -0; i < result.length; i++) {
                        body = body.replaceAll(result[i], data[result[i].substring(1, result[i].length - 1)])
                }

                return body
        }

        async Update(CollectionName, SchemaClassObj, pipeline, options = {}, insertlog = false) {

                var resp = {
                        'status': 400,
                        'message': Config.errmsg['dberror']
                }

                try {
                        const ObjSchemaModel = this.createmodel(CollectionName, SchemaClassObj)
                        const result = await ObjSchemaModel['objModel'].updateOne(pipeline[0], pipeline[1], options)
                        const updatedata = await ObjSchemaModel['objModel'].aggregate([{ $match: pipeline[0] }])

                        resp.status = 200
                        resp.message = Config.errmsg['update']
                        resp.data = updatedata[0]
                } catch (err) {
                        resp.message = Config.errmsg['error'] + ' ' + err.toString()
                        resp.status = 400

                        // Duplicate Data Error
                        if (err.code === 11000) {
                                console.log(err)
                                resp.message = Config.errmsg['isexist']
                                resp.status = 409
                        }
                        // Required field Error
                        else if (err.name === 'ValidationError') {
                                resp.message = Object.values(err.errors).map(val => val.message).toString()
                                //resp.message=Config.errmsg['required']
                                resp.status = 400
                        }
                }

                if (insertlog == true) {
                        //insert Logs of Operation 
                        this.insertlogdata(_RequestBody, _RequestHeaders, _IpAddress, _URL, CollectionName, 'u', resp.status, resp.message)
                }

                return resp
        }

        async Delete(CollectionName, SchemaClassObj, filter, options = {}, insertlog = false) {

                var resp = {
                        'status': 400,
                        'message': Config.errmsg['dberror']
                }

                try {
                        const ObjSchemaModel = this.createmodel(CollectionName, SchemaClassObj)
                        const result = await ObjSchemaModel['objModel'].deleteOne(filter, options)
                        resp.status = 200
                        resp.message = Config.errmsg['delete']
                        // return result

                } catch (err) {
                        resp.message = Config.errmsg['dberror'] + ' ' + err.toString()
                        resp.status = 400

                        // In case of ValidationError (though unlikely in delete)
                        if (err.name === 'ValidationError') {
                                resp.message = Object.values(err.errors).map(val => val.message).toString()
                                resp.status = 400
                        }
                }

                if (insertlog == true) {
                        //insert Logs of Operation 
                        this.insertlogdata(_RequestBody, _RequestHeaders, _IpAddress, _URL, CollectionName, 'd', resp.status, resp.message)
                }

                return resp
        }


        async UpdateMany(CollectionName, SchemaClassObj, pipeline) {
                const ObjSchemaModel = await this.createmodel(CollectionName, SchemaClassObj)
                const result = await ObjSchemaModel['objModel'].updateMany(pipeline[0], pipeline[1])

                return result
        }

        async DeleteMany(CollectionName, SchemaClassObj, pipeline) {
                var resp = {
                        'status': 400,
                        'message': Config.errmsg['dberror']
                }

                try {
                        if (this.DBType == 'MONGODB') {
                                const ObjSchemaModel = await this.createmodel(CollectionName, SchemaClassObj)
                                await ObjSchemaModel['objModel'].deleteMany(pipeline)

                                resp.status = 200
                                resp.message = Config.errmsg['delete']
                        }

                }
                catch (err) {
                        resp.message = Config.errmsg['dberror'] + ' ' + err.toString()
                        resp.status = 400
                }

                return resp
        }

        async getjwt(uid, unqkey, iss, useragent, aud) {

                try {
                        if (iss && uid && unqkey && useragent) {
                                // Session duration & rememberMe are managed strictly by the frontend
                                const tokenExpiry = "365d";

                                // PAYLOAD (unique jti guarantees every rotated token is a distinct string)
                                var payload = {
                                        uid: uid,
                                        unqkey: unqkey,
                                        useragent: useragent,
                                        jti: Methods.generateuuid()
                                };

                                // SIGNING OPTIONS
                                var signOptions = {
                                        issuer: iss,
                                        audience: aud, // Audience
                                        expiresIn: tokenExpiry,
                                        algorithm: "RS256",
                                };
                                var token = jwt.sign(payload, privateKEY, signOptions);


                                const nowMs = Date.now();
                                let data = {
                                        unqkey: unqkey,
                                        uid: uid,
                                        iss: iss,
                                        aud: aud || "",
                                        useragent: useragent,
                                        exp: tokenExpiry,
                                        entry_date: Methods.getdatetimestr(),
                                        logintimestamp: nowMs,
                                        isvalid: 1,
                                        token: token,
                                        rememberMe: false,
                                        last_activity: nowMs
                                }

                                // Replace previous active tokens for the same device/browser so logins don't pile up
                                if (!String(uid).includes("guest-")) {
                                        try {
                                                const TokenModel = this.createmodel('tblcloud_tokens', new _Tokenexpiry());
                                                if (TokenModel?.objModel) {
                                                        await TokenModel.objModel.updateMany(
                                                                { uid: String(uid), useragent: useragent, isvalid: 1 },
                                                                { $set: { isvalid: 0 } }
                                                        );
                                                }
                                        } catch (cleanupErr) {
                                                console.error("Failed to replace old device sessions:", cleanupErr?.message || cleanupErr);
                                        }
                                }

                                // let tokenexpiry = Object.assign(new _Tokenexpiry(), data)
                                const chk = await this.executedata('i', new _Tokenexpiry(), 'tblcloud_tokens', data)

                                return token;
                        }
                } catch (err) {
                        console.log(err);
                }
        }

        async authanticateuser(token, uid, unqkey) {
                try {
                        //VALIDATE TOKEN
                        var resp = await this.validatejwt(token, uid, unqkey);
                        //TOKEN VALIDATED
                        if (resp.status == 200) {
                                const errmsg = Config.errmsg;

                                if (uid.includes("guest-") !== false) {
                                        //For Guest User Without login
                                        resp.status = 200;
                                        resp.message = errmsg["uservalidate"];
                                } else {
                                        const cacheKey = String(uid);
                                        if (!this._userExistsCache) this._userExistsCache = new Map();
                                        const cachedExpiry = this._userExistsCache.get(cacheKey);
                                        if (cachedExpiry && Date.now() < cachedExpiry) {
                                                resp.status = 200;
                                                resp.message = errmsg['uservalidate'];
                                        } else {
                                                const ObjectId = Methods.getObjectId()

                                                const pipeline = [{ $match: { "_id": new ObjectId(uid) } }]
                                                const user = await MainDB.getmenual("tblcloud_customerdetails", new _CustomerDetails(), pipeline)
                                                //VALIDATE USERROLE ID
                                                if (user.ResultData.length > 0) {
                                                        this._userExistsCache.set(cacheKey, Date.now() + 60000);
                                                        resp.status = 200
                                                        resp.message = errmsg['uservalidate']
                                                } else {
                                                        this._userExistsCache.delete(cacheKey);
                                                        resp.status = 401
                                                        resp.message = "User not found"
                                                }
                                        }
                                }
                        }

                        return resp;
                } catch (err) {
                        console.log(err);
                }
        }

        async validatejwt(token, uid, unqkey) {
                try {
                        if (!token) {
                                return { status: 401, message: "Token missing" };
                        }

                        // ✅ Strip out "Bearer " if present
                        if (token.startsWith("Bearer ")) {
                                token = token.split(" ")[1];
                        }

                        let decoded;
                        try {
                                decoded = jwt.verify(token, publicKEY, { algorithms: ["RS256"] });
                        } catch (err) {
                                console.log("❌ JWT verification failed:", err);
                                if (err.name === "TokenExpiredError") {
                                        return { status: 401, message: "Token expired" };
                                }
                                return { status: 401, message: "Invalid token" };
                        }

                        // 🔍 Validate required fields match


                        if (!decoded || decoded.uid !== uid || decoded.unqkey !== unqkey) {
                                return { status: 401, message: "Token user mismatch" };
                        }
                        // Strict single-active-JWT match: if an old/deleted/replaced token is sent, reject immediately (401)
                        const TokenModel = this.createmodel("tblcloud_tokens", new _Tokenexpiry());
                        const activeToken = TokenModel?.objModel
                                ? await TokenModel.objModel.findOne({
                                        unqkey: unqkey,
                                        uid: uid.toString(),
                                        token: token,
                                        isvalid: 1
                                })
                                : null;

                        if (!activeToken) {
                                return { status: 401, message: "Token invalid, expired, or already used. Please log in again." };
                        }

                        // Rotate JWT on every authenticated request (no backend rememberMe limit — frontend manages TTL)
                        const newPayload = {
                                uid: decoded.uid,
                                unqkey: decoded.unqkey,
                                useragent: decoded.useragent || activeToken.useragent || "",
                                jti: Methods.generateuuid()
                        };
                        const newSignOptions = {
                                issuer: decoded.iss || activeToken.iss || "cloudnet_web",
                                expiresIn: "365d",
                                algorithm: "RS256"
                        };
                        if (decoded.aud || activeToken.aud) {
                                newSignOptions.audience = decoded.aud || activeToken.aud;
                        }
                        const newToken = jwt.sign(newPayload, privateKEY, newSignOptions);

                        // Atomically replace & delete the old JWT so reusing it immediately fails with 401
                        const rotated = await TokenModel.objModel.updateOne(
                                { _id: activeToken._id, token: token, isvalid: 1 },
                                { $set: { token: newToken, last_activity: Date.now() } }
                        );

                        if (!rotated || rotated.matchedCount === 0) {
                                return { status: 401, message: "Token invalid or already replaced. Please log in again." };
                        }

                        return {
                                status: 200,
                                message: "Token valid",
                                token: newToken,
                                key: newToken,
                                uid: uid.toString(),
                                unqkey: decoded.unqkey,
                        };
                } catch (err) {
                        console.error("validatejwt Error:", err);
                        return { status: 500, message: "Internal Server Error", error: err.message };
                }
        }

        async TokenExpireforLogout(token, uid, unqkey) {
                try {
                        const tokenRecord = await this.Update("tblcloud_tokens", new _Tokenexpiry(), [{ token: token, uid: uid, unqkey: unqkey }, { isvalid: 0 }]);
                        if (tokenRecord.status == 200) {
                                return true
                        }
                        return false
                } catch (error) {
                        return error
                }

        }

        async getmenual(CollectionName, SchemaClassObj, pipeline, requiredPage = {}, sort = {}, fieldorder = false, projection = {}, customeFiledOrder = {}, internalCall = false,) {
                try {
                        const ObjSchemaModel = await this.createmodel(CollectionName, SchemaClassObj)
                        var ResultData
                        var ResponseData = {}
                        var currentpage = 0
                        var nextpage = 0
                        var Documents = 0

                        var countPipeline = [...pipeline]
                        countPipeline.push({ $count: "doccount" })

                        if (Object.keys(projection).length !== 0) {
                                pipeline.push({
                                        '$project': projection
                                })
                        }
                        if (Object.keys(sort).length !== 0) {
                                pipeline.push({
                                        "$sort": sort
                                })
                        }

                        if (Object.keys(requiredPage).length !== 0) {

                                currentpage = requiredPage.pageno
                                pipeline.push(
                                        {
                                                "$limit": requiredPage.pagelimit + requiredPage.skip
                                        },
                                        {
                                                "$skip": requiredPage.skip
                                        },
                                )

                                ResultData = await ObjSchemaModel['objModel'].aggregate(pipeline).collation({ locale: "en", strength: 1 }).allowDiskUse(true);

                                const countDoc = await ObjSchemaModel['objModel'].aggregate(countPipeline)
                                if (countDoc && countDoc[0] && countDoc[0].doccount) {
                                        Documents = countDoc[0].doccount
                                }

                                var totalPage = Math.ceil(Documents / requiredPage.pagelimit)
                                if (totalPage > currentpage)
                                        nextpage = 1
                        }
                        else {
                                ResultData = await ObjSchemaModel['objModel'].aggregate(pipeline)
                        }

                        // get data 
                        var fieldorderdata = 0

                        if (fieldorder) {

                                const ObjSchemaModelOrder = this.createmodel('tblfieldorder', new _FieldOrder())
                                let fieldpage = customeFiledOrder.pagename ? customeFiledOrder.pagename : CollectionName

                                fieldorderdata = await ObjSchemaModelOrder['objModel'].findOne({ 'userid': RequestHeaders.uid, 'pagename': fieldpage }, { '_id': 0, 'fields': '$fields' })

                                //new addon
                                const Obj = SchemaClassObj
                                var fieldorder

                                // if (customeFiledOrder.staticOrder) {
                                //     fieldorder = customeFiledOrder.staticOrder
                                // } else if (typeof Obj.getFieldOrder === 'function') {
                                //     fieldorder = Obj.getFieldOrder()
                                // }

                                var updatedFields = []

                                //if static has field add

                                if (fieldorderdata && fieldorder && fieldorder.fields) {
                                        fieldorderdata.fields.map(function (o) {
                                                let staticField = fieldorder.fields.find(k => k.field == o.field)
                                                if (staticField) {
                                                        staticField.active = o.active
                                                        updatedFields.push(staticField)
                                                }
                                        })
                                }


                                // if(fieldorderdata && fieldorder && fieldorder.fields){
                                // 	fieldorderdata.fields.map(function(o){
                                // 		let staticField = fieldorder.fields.find(k=>k.field == o.field)
                                // 		if(staticField){
                                // 			staticField.active = o.active
                                // 			updatedFields.push(o)
                                // 		}
                                // 	})
                                // }

                                //add from static if not exist on data
                                if (fieldorder && fieldorder.fields) {
                                        fieldorder.fields.map(function (o) {
                                                let staticField
                                                if (fieldorderdata) { staticField = fieldorderdata.fields.find(k => k.field == o.field) }
                                                if (staticField) { } else {
                                                        updatedFields.push(o)
                                                }
                                        })
                                }

                                //freezed fields first
                                updatedFields.sort(function (a, b) { return b.freeze - a.freeze })
                                fieldorderdata = { fields: updatedFields }
                        }


                        // ResponseData.fromdb = this.DBName
                        ResponseData.ResultData = ResultData
                        ResponseData.currentpage = currentpage
                        ResponseData.nextpage = nextpage
                        ResponseData.totaldocs = Documents
                        ResponseData.fieldorderdata = fieldorderdata

                        return ResponseData

                } catch (err) {
                        console.log(err);

                        return {
                                ResultData: [],
                                currentpage: 0,
                                nextpage: 0
                        }
                }

        }

        async FindOne(CollectionName, SchemaClassObj, pipeline, projection = {}) {
                const ObjSchemaModel = await this.createmodel(CollectionName, SchemaClassObj);

                // If projection is empty, don't apply it (i.e., return all fields)
                const projectionQuery = Object.keys(projection).length ? projection : null;

                var ResultData = await ObjSchemaModel['objModel']
                        .findOne(pipeline)
                        .collation({ locale: "en", strength: 1 })
                        .select(projectionQuery);  // Apply projection if provided, otherwise return all fields

                return ResultData;
        }

        getDBName() {
                return this.DBName;
        }
        getDBUser() {
                return this.DBUser;
        }
        getDBHost() {
                return this.DBHost;
        }
        getDBPass() {
                return this.DBPass;
        }
        getDBPort() {
                return this.DBPort;
        }
        getDBType() {
                return this.DBType;
        }
        getDBConn() {
                return this.DBConn;
        }

        setDBName(DBName) {
                this.DBName = DBName;
        }
        setDBUser(DBUser) {
                this.DBUser = DBUser;
        }
        setDBHost(DBHost) {
                this.DBHost = DBHost;
        }
        setDBPass(DBPass) {
                this.DBPass = DBPass;
        }
        setDBPort(DBPort) {
                this.DBPort = DBPort;
        }
        setDBType(DBType) {
                this.DBType = DBType;
        }
        setDBConn(DBConn) {
                this.DBConn = DBConn;
        }
}

export default DB;