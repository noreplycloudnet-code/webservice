import { Config, Methods, MainDB } from "../../config/Init.js"
import _CustomerDetails from "../../model/CustomerDetails/CustomerDetails.js"

import _FireBaseToken from "../../model/FireBaseToken.js"
import _BGImages from "../../model/BGImages.js"
import _Permissions from "../../model/Permissions.js"
import _Menu from "../../model/Menu.js"
import _VisitorCount from "../../model/VisitorCount.js"
import _TelegramSession from "../../model/TelegramSession.js"
import jwt from "jsonwebtoken"
import _Tokenexpiry from "../../model/Tokenexpiry.js"

const ObjectId = Methods.getObjectId()

function getDeviceKey(ua) {
        if (!ua) return "unknown|unknown";
        let device = "unknown";
        if (ua.includes("Windows")) device = "windows";
        else if (ua.includes("Mac OS")) device = "mac";
        else if (ua.includes("Linux")) device = "linux";
        else if (ua.includes("Android")) device = "android";
        else if (ua.includes("iPhone") || ua.includes("iPad")) device = "ios";

        let browser = "unknown";
        if (ua.includes("Edg")) browser = "edge";
        else if (ua.includes("Chrome")) browser = "chrome";
        else if (ua.includes("Firefox")) browser = "firefox";
        else if (ua.includes("Safari")) browser = "safari";

        return `${device}|${browser}`;
}

function getSessionTimestamp(s) {
        if (s?.last_activity) return Number(s.last_activity);
        if (s?.logintimestamp) return Number(s.logintimestamp);
        if (s?.entry_date) {
                const parsed = new Date(s.entry_date).getTime();
                if (!isNaN(parsed)) return parsed;
        }
        if (s?.createdAt) {
                const parsed = new Date(s.createdAt).getTime();
                if (!isNaN(parsed)) return parsed;
        }
        return 0;
}
class Signup {
        async health(req, res, next) {
                var ResponseBody = {}
                ResponseBody.status = 401
                ResponseBody.message = Config.resstatuscode['401']
                try {
                        res.status(200).send({ message: "healthy" });
                }
                catch (err) {
                        req.ResponseBody = { status: 500, message: Config.resstatuscode["500"], err }
                        next()
                }
        }

        async CustomerGetaccesstoken(req, res, next) {
                try {
                        var ResponseBody = {}
                        var ResponseHeaders = {}
                        ResponseBody.status = 401
                        ResponseBody.message = Config.getResponsestatuscode()['401']
                        if (Methods.VerifyGetaccessToken(req.headers.key, req.headers.unqkey, req.headers.unqid, req.headers.id)) {
                                var unqkey = Methods.generateuuid()
                                var iss = req.headers.issuer
                                var uid = 'guest-' + req.headers['user-agent']
                                var aud = req.headers.host
                                let resp = await MainDB.getmenual(
                                        "tblcloud_customerdetails",
                                        new _CustomerDetails(),
                                        [
                                                {
                                                        $match: {
                                                                $or: [
                                                                        { email: req.headers.code },
                                                                        { uniqueid: req.headers.code },
                                                                        { number: req.headers.code }
                                                                ]
                                                        }
                                                }
                                        ]
                                );
                                if (!resp.ResultData.length) {
                                        ResponseBody.status = 400
                                        ResponseBody.message = "Invalid Details"
                                        req.ResponseBody = ResponseBody
                                        return next()
                                }
                                uid = resp.ResultData[0]._id
                                var token = await MainDB.getjwt(uid, unqkey, iss, req.headers['user-agent'], aud)

                                ResponseBody.status = 200
                                ResponseBody.message = Config.getResponsestatuscode()['200']
                                ResponseHeaders.token = token
                                ResponseHeaders.iss = iss
                                ResponseHeaders.unqkey = unqkey
                                ResponseHeaders.uid = uid
                        } else {
                                ResponseBody.status = 401
                                ResponseBody.message = Config.getResponsestatuscode()['401']
                        }
                        let status = ResponseBody['status']
                        console.log('Received Token:', req.headers.key);
                        console.log('Issuer:', req.headers.issuer);

                        res.set(ResponseHeaders)
                        res.status(status).send(ResponseBody);
                } catch (err) {
                        req.ResponseBody = { status: 500, message: Config.resstatuscode["500"], err }
                        next()
                }
        }

        async Register(req, res, next) {
                try {
                        const { name, number, email, password, encryptedSession } = req.body;

                        if (!name || !number || !email || !password) {
                                req.ResponseBody = {
                                        status: 400,
                                        message: Config.errmsg['requireddata']
                                }
                                return next();
                        }

                        const verifypwd = Methods.validatePassword(password);
                        if (verifypwd.status !== 200) {
                                console.error("Password validation failed:", verifypwd.message);
                                return res.status(verifypwd.status).json(verifypwd);
                        }

                        const validatedata = Methods.validateEmailAndPhone(email, number);
                        if (validatedata.status === 400) {
                                req.ResponseBody = {
                                        status: validatedata.status,
                                        message: validatedata.message
                                };
                                return next();
                        }

                        const checkUser = await MainDB.getmenual("tblcloud_customerdetails", new _CustomerDetails(), [{
                                $match: {
                                        $or: [{ number: number }, { email: email }]
                                }
                        }]);

                        if (checkUser?.ResultData?.length > 0) {
                                const existing = checkUser.ResultData[0];
                                let errorMessage = "Email or mobile already exists.";
                                if (existing.email === email && existing.number === number) {
                                        errorMessage = "Both email and mobile number are already registered.";
                                } else if (existing.email === email) {
                                        errorMessage = "This email is already registered.";
                                } else if (existing.number === number) {
                                        errorMessage = "This mobile number is already registered.";
                                }

                                req.ResponseBody = {
                                        status: 400,
                                        message: errorMessage
                                };
                                return next();
                        }

                        const data = {
                                name,
                                number,
                                email,
                                create_at: Methods.getdatetimeisostr(),
                                verifycontect: !!encryptedSession
                        };

                        data.password = Methods.encryptPassword(password, data.create_at);
                        data.uniqueid = await Methods.GetRandomCustomerId()

                        const check = await MainDB.executedata('i', new _CustomerDetails(), "tblcloud_customerdetails", data);

                        let template = Config.emailtemplates['welcomeletter'];
                        let senddata = {
                                name: name,
                                appurl: Config.moonlightcafe
                        };
                        await MainDB.sendMail('', [email], template, '', senddata);

                        if (check.status === 200) {
                                const newUserId = check.data._id.toString();
                                const unqkey = Methods.generateuuid();
                                const iss = req.headers.issuer || "cloudnet_web";
                                const aud = req.headers.host || "";
                                const token = await MainDB.getjwt(newUserId, unqkey, iss, req.headers['user-agent'] || "", aud);

                                res.set({
                                        token: token,
                                        uid: newUserId,
                                        unqkey: unqkey
                                });

                                // If user verified Telegram during registration, link it now!
                                if (encryptedSession) {
                                        const sessionData = {
                                                userid: newUserId,
                                                phoneNumber: number,
                                                sessionString: encryptedSession,
                                                status: 1,
                                                lastLogin: new Date()
                                        };
                                        await MainDB.executedata('i', new _TelegramSession(), "tblcloud_telegramsession", sessionData);
                                }
                        }

                        req.ResponseBody = {
                                status: check.status,
                                message: check.status == 200 ? "Registration successful" : check.message
                        };
                        return next();

                } catch (error) {
                        console.error(error);
                        req.ResponseBody = {
                                status: 500,
                                message: Config.resstatuscode["500"],
                                error: error.message || error
                        };
                        return next();
                }
        }

        async Login(req, res, next) {
                try {
                        const { email, password, rememberMe } = req.body;

                        if (!email || !password) {
                                req.ResponseBody = {
                                        status: 400,
                                        message: "Please provide both email/number and password."
                                };
                                return next();
                        }
                        const chkdata = await Methods.CheckEmailMobileNumberCustomerCodeForLogin(email)
                        const user = chkdata.data;

                        if (!user) {
                                req.ResponseBody = {
                                        status: 400,
                                        message: chkdata.message
                                        // message: "No account found with this Email or Number."
                                };
                                return next();
                        }

                        const now = new Date();

                        if (user.lockUntil && user.lockUntil > now) {
                                const minutes = Math.ceil((user.lockUntil - now) / (60 * 1000));
                                req.ResponseBody = {
                                        status: 403,
                                        message: `Account is temporarily locked. Try again in ${minutes} minute(s).`
                                };
                                return next();
                        }

                        const isMatch = Methods.decryptPassword(user.password, user.create_at);
                        if (isMatch !== password) {
                                const newAttempts = (user.failedLoginAttempts || 0) + 1;

                                const updateFields = {
                                        failedLoginAttempts: newAttempts
                                };

                                if (newAttempts >= 5) {
                                        updateFields.lockUntil = new Date(Date.now() + 2 * 60 * 1000); // 10 minutes
                                        updateFields.failedLoginAttempts = 0; // reset count after locking
                                }

                                await MainDB.Update("tblcloud_customerdetails", new _CustomerDetails(), [{ _id: user._id }, updateFields]);


                                req.ResponseBody = {
                                        status: 400,
                                        message: "Invalid Password!"
                                };
                                return next();
                        }

                        await MainDB.Update("tblcloud_customerdetails", new _CustomerDetails(), [{ _id: user._id }, {
                                failedLoginAttempts: 0,
                                lockUntil: null
                        }]);

                        const unqkey = Methods.generateuuid();
                        const iss = req.headers.issuer || "cloudnet_web";
                        const aud = req.headers.host || "";
                        const token = await MainDB.getjwt(user._id.toString(), unqkey, iss, req.headers['user-agent'] || "", aud, rememberMe ? "365d" : "10h", !!rememberMe);

                        res.set({
                                token: token,
                                uid: user._id.toString(),
                                unqkey: unqkey
                        });

                        req.ResponseBody = {
                                status: 200,
                                message: "Success! You're logged in.",
                                name: user.name,
                                number: user.number,
                                uniqueid: user.uniqueid,
                                email: user.email,
                                _id: user._id
                        };

                        return next();
                } catch (error) {
                        console.error("Login error:", error);
                        req.ResponseBody = {
                                status: 500,
                                message: Config.resstatuscode["500"],
                                error: error.message || error
                        };
                        return next();
                }
        }

        async GoogleLogin(req, res, next) {
                try {
                        const { name, email, number } = req.body;

                        if (!email || !name) {
                                req.ResponseBody = {
                                        status: 400,
                                        message: "Name and email are required for Google login."
                                };
                                return next();
                        }

                        const userResult = await MainDB.getmenual("tblcloud_customerdetails", new _CustomerDetails(), [
                                {
                                        $match: { email: email }
                                }
                        ]);

                        let user = userResult.ResultData[0];

                        if (!user) {
                                const now = Methods.getdatetimeisostr();
                                const password = Methods.generateRandomString(16)

                                const registerData = {
                                        name,
                                        email,
                                        number: number || "",
                                        create_at: now,
                                        isGoogleAccount: 1,
                                        // password: password
                                };

                                registerData.password = Methods.encryptPassword(password, now);
                                registerData.uniqueid = await Methods.GetRandomCustomerId()

                                const insertRes = await MainDB.executedata('i', new _CustomerDetails(), "tblcloud_customerdetails", registerData);

                                if (insertRes.status !== 200) {
                                        req.ResponseBody = {
                                                status: 500,
                                                message: "User registration via Google failed."
                                        };
                                        return next();
                                }

                                let template = Config.emailtemplates['googleloginmail'];
                                let senddata = {
                                        name: name,
                                        email: email,
                                        password: password
                                };
                                await MainDB.sendMail('', [email], template, '', senddata);
                                user = registerData;
                                user._id = insertRes.data._id;
                        }

                        req.ResponseBody = {
                                status: 200,
                                message: "Google login successful",
                                name: user.name,
                                number: user.number,
                                uniqueid: user.uniqueid,
                                email: user.email,
                                _id: user._id
                        };
                        return next();
                } catch (error) {
                        console.error("Google login error:", error);
                        req.ResponseBody = {
                                status: 500,
                                message: Config.resstatuscode["500"],
                                error: error.message || error
                        };
                        return next();
                }
        }

        async LogOut(req, res, next) {
                try {
                        let ResponseBody = {}
                        const logout = await MainDB.TokenExpireforLogout(req.headers.token, req.headers.uid, req.headers.unqkey)
                        if (logout) {
                                ResponseBody.status = 200
                                ResponseBody.message = "Log Out Success!"
                        } else {
                                ResponseBody.status = 400
                                ResponseBody.message = "Error for Logout!"
                        }
                        req.ResponseBody = ResponseBody
                        next()
                } catch (error) {
                        console.error("Login error:", error);
                        req.ResponseBody = { status: 500, message: "Internal Server Error", error: error.message };
                        return next();
                }
        }

        async GetDeviceToken(req, res, next) {
                try {
                        let ResponseBody = {}

                        if (!req.headers.uid || !req.body.token) {
                                ResponseBody.status = 400
                                ResponseBody.message = "UID and token required"
                                req.ResponseBody = ResponseBody
                                return next()
                        }

                        const deviceBody = {
                                token: req.body.token,
                                uid: req.headers.uid, // KEEP STRING
                                platform: req.headers.platform || "web",
                                useragent: req.headers["user-agent"],
                                ipaddress: req.headers["x-forwarded-for"] || req.connection.remoteAddress,
                                isexpired: 0,
                                appupdate: Methods.getdatetimeisostr(),
                                edate: Methods.getdatetimeisostr()
                        }

                        const existing = await MainDB.FindOne(
                                "tblcloud_firebasetoken",
                                new _FireBaseToken(),
                                { uid: deviceBody.uid, token: deviceBody.token }
                        )

                        let resp
                        if (existing) {
                                deviceBody._id = existing._id
                                resp = await MainDB.executedata("u", new _FireBaseToken(), "tblcloud_firebasetoken", deviceBody)
                        } else {
                                resp = await MainDB.executedata("i", new _FireBaseToken(), "tblcloud_firebasetoken", deviceBody)
                        }

                        ResponseBody.status = resp.status
                        ResponseBody.message = resp.message
                        req.ResponseBody = ResponseBody
                        next()

                } catch (error) {
                        console.error("GetDeviceToken error:", error)
                        req.ResponseBody = { status: 500, message: "Internal Server Error" }
                        next()
                }
        }

        async LoginData(req, res, next) {
                try {
                        let ResponseBody = {}
                        let permission = []
                        let employee
                        const uid = req.headers.uid || req.body?.uid
                        const uidObj = ObjectId.isValid(uid) ? new ObjectId(uid) : null
                        if (uidObj) {
                                const employeeResp = await MainDB.getmenual(
                                        "tblcloud_customerdetails",
                                        new _CustomerDetails(),
                                        [{ $match: { _id: uidObj } }, {
                                                $project: {
                                                        _id: 1, uniqueid: 1, name: 1, number: 1, email: 1
                                                }
                                        }]
                                )
                                employee = employeeResp.ResultData[0] || {}
                        }
                        if (!permission.length) {
                                const menuresp = await MainDB.getmenual("tblcloud_menus", new _Menu(), [{ $match: { isactive: 1, defaultpermission: 1 } }, { $sort: { displayorder: 1 } }])
                                const menus = menuresp.ResultData
                                const defaultmenus = menus.map((menu) => ({
                                        _id: new ObjectId(),
                                        menu_id: menu._id,
                                        menu_name: menu.name,
                                        menu_alias: menu.redirecturl || menu.name,
                                        view: 1,
                                        insert: 1,
                                        update: 1,
                                        delete: 1
                                }))
                                permission = defaultmenus
                        }
                        const allMenusResp = await MainDB.getmenual("tblcloud_menus", new _Menu(), [{ $match: { isactive: 1 } }, { $sort: { displayorder: 1 } }]);
                        const menusList = allMenusResp.ResultData || [];

                        ResponseBody.status = 200
                        ResponseBody.message = "Success"
                        ResponseBody.data = employee
                        ResponseBody.menus = menusList
                        ResponseBody.permission = permission
                        req.ResponseBody = ResponseBody
                        next()
                } catch (error) {
                        console.log(error)
                        req.ResponseBody = { status: 500, message: "Internal Server Error" }
                        next()
                }
        }

        async GetActiveSessions(req, res, next) {
                try {
                        let uid = req.headers.uid;
                        if (!uid) {
                                req.ResponseBody = { status: 400, message: "Unauthorized" };
                                return next();
                        }

                        const rawHeaderToken = req.headers.token || "";
                        const currentToken = rawHeaderToken.startsWith("Bearer ")
                                ? rawHeaderToken.slice(7).trim()
                                : rawHeaderToken.trim();

                        const sessionsResp = await MainDB.getmenual("tblcloud_tokens", new _Tokenexpiry(), [
                                { $match: { uid: String(uid), isvalid: 1 } },
                                { $sort: { last_activity: -1, logintimestamp: -1, createdAt: -1 } }
                        ]);

                        const allRows = sessionsResp.ResultData || [];
                        const now = Date.now();
                        const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
                        const toInvalidateIds = [];
                        const validRows = [];

                        for (const s of allRows) {
                                const isCurrent = Boolean(currentToken && s.token === currentToken);
                                let isExpired = false;

                                if (!isCurrent) {
                                        // Check JWT exp claim
                                        try {
                                                const decoded = jwt.decode(s.token);
                                                if (decoded?.exp && decoded.exp * 1000 < now) {
                                                        isExpired = true;
                                                }
                                        } catch (_) {}

                                        // Check Remember Me 30-day inactivity rule
                                        if (!isExpired && s.rememberMe) {
                                                const lastAct = getSessionTimestamp(s);
                                                if (lastAct > 0 && now - lastAct > ONE_MONTH_MS) {
                                                        isExpired = true;
                                                }
                                        }
                                }

                                if (isExpired) {
                                        toInvalidateIds.push(s._id);
                                } else {
                                        validRows.push({ ...s, isCurrent });
                                }
                        }

                        // Ensure current session is evaluated first, then newest activity
                        validRows.sort((a, b) => {
                                if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
                                return getSessionTimestamp(b) - getSessionTimestamp(a);
                        });

                        // Deduplicate by device/browser — keep latest (or current) per device, invalidate older duplicates
                        const seenDevices = new Set();
                        const dedupedSessions = [];
                        for (const s of validRows) {
                                const key = getDeviceKey(s.useragent);
                                if (seenDevices.has(key)) {
                                        toInvalidateIds.push(s._id);
                                        continue;
                                }
                                seenDevices.add(key);
                                dedupedSessions.push({
                                        _id: s._id,
                                        useragent: s.useragent,
                                        ip: s.ip || null,
                                        entry_date: s.entry_date,
                                        last_activity: s.last_activity || s.logintimestamp || null,
                                        logintimestamp: s.logintimestamp || null,
                                        isCurrent: s.isCurrent
                                });
                        }

                        // Clean up expired & superseded duplicate rows in MongoDB in background
                        if (toInvalidateIds.length > 0) {
                                const TokenModel = MainDB.createmodel("tblcloud_tokens", new _Tokenexpiry());
                                if (TokenModel?.objModel) {
                                        TokenModel.objModel.updateMany(
                                                { _id: { $in: toInvalidateIds }, uid: String(uid) },
                                                { $set: { isvalid: 0 } }
                                        ).catch(e => console.error("Session cleanup error:", e?.message || e));
                                }
                        }

                        req.ResponseBody = {
                                status: 200,
                                message: "Success",
                                data: dedupedSessions
                        };
                        next();
                } catch (error) {
                        console.error("GetActiveSessions error:", error);
                        req.ResponseBody = { status: 500, message: "Internal Server Error" };
                        next();
                }
        }

        async RevokeSession(req, res, next) {
                try {
                        const { tokenId } = req.body;
                        let uid = req.headers.uid;
                        if (!uid || !tokenId) {
                                req.ResponseBody = { status: 400, message: "Invalid request" };
                                return next();
                        }

                        await MainDB.Update("tblcloud_tokens", new _Tokenexpiry(), [
                                { _id: new ObjectId(tokenId), uid: uid },
                                { isvalid: 0 }
                        ]);

                        req.ResponseBody = { status: 200, message: "Session revoked" };
                        next();
                } catch (error) {
                        console.error("RevokeSession error:", error);
                        req.ResponseBody = { status: 500, message: "Internal Server Error" };
                        next();
                }
        }
}


export default Signup
