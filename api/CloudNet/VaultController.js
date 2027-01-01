import crypto from "crypto";
import { MainDB, Config, Methods } from "../../config/Init.js";
import _CustomerDetails from "../../model/CustomerDetails/CustomerDetails.js";
import _File from "../../model/File.js";

const VAULT_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SCRYPT_KEY_LEN = 64;

function getVaultSecret() {
    return `${Config.tokenkey || "cloudnet_vault"}:hidden_vault_v1`;
}

function hashVaultPassword(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEY_LEN).toString("hex");
    return `${salt}:${derived}`;
}

function verifyVaultPassword(password, storedHash) {
    if (!storedHash || typeof storedHash !== "string" || !storedHash.includes(":")) return false;
    const [salt, keyHex] = storedHash.split(":");
    if (!salt || !keyHex) return false;
    const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEY_LEN);
    const keyBuf = Buffer.from(keyHex, "hex");
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
}

export function signVaultToken(userid) {
    const payload = Buffer.from(
        JSON.stringify({
            uid: String(userid),
            scope: "vault",
            exp: Date.now() + VAULT_TOKEN_TTL_MS,
        })
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", getVaultSecret()).update(payload).digest("base64url");
    return `${payload}.${sig}`;
}

export function verifyVaultToken(token, expectedUid = null) {
    if (!token || typeof token !== "string" || !token.includes(".")) return null;
    try {
        const [payload, sig] = token.split(".");
        if (!payload || !sig) return null;
        const expectedSig = crypto.createHmac("sha256", getVaultSecret()).update(payload).digest("base64url");
        const sigBuf = Buffer.from(sig);
        const expectedBuf = Buffer.from(expectedSig);
        if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
            return null;
        }
        const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        if (!parsed || parsed.scope !== "vault" || !parsed.uid) return null;
        if (!parsed.exp || Date.now() > parsed.exp) return null;
        if (expectedUid && String(parsed.uid) !== String(expectedUid)) return null;
        return parsed;
    } catch {
        return null;
    }
}

class VaultController {
    async _getUser(userid) {
        const ObjectId = Methods.getObjectId();
        const userResp = await MainDB.getmenual(
            "tblcloud_customerdetails",
            new _CustomerDetails(),
            [{ $match: { _id: new ObjectId(userid) } }]
        );
        return userResp?.ResultData?.[0] || null;
    }

    getStatus = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const user = await this._getUser(userid);
            if (!user) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }
            const vaultToken = req.headers["x-vault-token"];
            const unlocked = Boolean(verifyVaultToken(vaultToken, userid));
            req.ResponseBody = {
                status: 200,
                message: "Vault status fetched",
                data: {
                    hasPassword: Boolean(user.vaultPasswordHash),
                    unlocked,
                },
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to fetch vault status" };
            next();
        }
    };

    setupPassword = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const { password } = req.body || {};
            if (!password || String(password).length < 4) {
                req.ResponseBody = { status: 400, message: "Password must be at least 4 characters." };
                return next();
            }

            const user = await this._getUser(userid);
            if (!user) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }
            if (user.vaultPasswordHash) {
                req.ResponseBody = { status: 409, message: "Hidden folder password is already set. Please unlock instead." };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            const hash = hashVaultPassword(password);
            await MainDB.Update(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ _id: new ObjectId(userid) }, { $set: { vaultPasswordHash: hash } }]
            );

            const vaultToken = signVaultToken(userid);
            req.ResponseBody = {
                status: 200,
                message: "Hidden folder password set successfully.",
                data: { vaultToken, hasPassword: true },
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to set password" };
            next();
        }
    };

    unlock = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const { password } = req.body || {};
            if (!password) {
                req.ResponseBody = { status: 400, message: "Password is required." };
                return next();
            }

            const user = await this._getUser(userid);
            if (!user) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }
            if (!user.vaultPasswordHash) {
                req.ResponseBody = {
                    status: 409,
                    message: "Password is not set yet.",
                    data: { needsPasswordSetup: true },
                };
                return next();
            }

            if (!verifyVaultPassword(password, user.vaultPasswordHash)) {
                req.ResponseBody = { status: 401, message: "Incorrect password." };
                return next();
            }

            const vaultToken = signVaultToken(userid);
            req.ResponseBody = {
                status: 200,
                message: "Hidden folder unlocked.",
                data: { vaultToken },
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to unlock hidden folder" };
            next();
        }
    };

    changePassword = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const { currentPassword, newPassword } = req.body || {};
            if (!currentPassword || !newPassword) {
                req.ResponseBody = { status: 400, message: "Current and new passwords are required." };
                return next();
            }
            if (String(newPassword).length < 4) {
                req.ResponseBody = { status: 400, message: "New password must be at least 4 characters." };
                return next();
            }

            const user = await this._getUser(userid);
            if (!user) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }
            if (!user.vaultPasswordHash) {
                req.ResponseBody = {
                    status: 409,
                    message: "Password is not set yet.",
                    data: { needsPasswordSetup: true },
                };
                return next();
            }
            if (!verifyVaultPassword(currentPassword, user.vaultPasswordHash)) {
                req.ResponseBody = { status: 401, message: "Current password is incorrect." };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            const hash = hashVaultPassword(newPassword);
            await MainDB.Update(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ _id: new ObjectId(userid) }, { $set: { vaultPasswordHash: hash } }]
            );

            const vaultToken = signVaultToken(userid);
            req.ResponseBody = {
                status: 200,
                message: "Hidden folder password changed successfully.",
                data: { vaultToken },
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to change password" };
            next();
        }
    };

    getHiddenFiles = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const vaultToken = req.headers["x-vault-token"];
            if (!verifyVaultToken(vaultToken, userid)) {
                req.ResponseBody = { status: 403, message: "Hidden folder is locked.", data: { locked: true } };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            const filesResp = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [
                    { $match: { userId: new ObjectId(userid), isDeleted: 0, isHidden: 1 } },
                    { $sort: { hiddenAt: -1, name: 1 } },
                ]
            );

            req.ResponseBody = {
                status: 200,
                message: "Hidden files fetched successfully",
                data: { files: filesResp.ResultData || [] },
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to fetch hidden files" };
            next();
        }
    };

    hideFiles = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const { fileId, fileIds } = req.body || {};
            const ids = Array.isArray(fileIds) ? fileIds : (fileId ? [fileId] : []);
            if (ids.length === 0) {
                req.ResponseBody = { status: 400, message: "At least one file ID is required." };
                return next();
            }

            const user = await this._getUser(userid);
            if (!user) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }
            if (!user.vaultPasswordHash) {
                req.ResponseBody = {
                    status: 409,
                    message: "Please set a hidden folder password first.",
                    data: { needsPasswordSetup: true },
                };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            const objectIds = ids.map((id) => new ObjectId(id));

            await MainDB.UpdateMany(
                "tblcloud_files",
                new _File(),
                [
                    { _id: { $in: objectIds }, userId: new ObjectId(userid), isDeleted: 0 },
                    { $set: { isHidden: 1, hiddenAt: new Date(), isStarred: 0 } },
                ]
            );

            req.ResponseBody = {
                status: 200,
                message: ids.length > 1 ? `${ids.length} files moved to hidden folder.` : "File moved to hidden folder.",
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to move file to hidden folder" };
            next();
        }
    };

    unhideFile = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const vaultToken = req.headers["x-vault-token"];
            if (!verifyVaultToken(vaultToken, userid)) {
                req.ResponseBody = { status: 403, message: "Hidden folder is locked.", data: { locked: true } };
                return next();
            }

            const { fileId } = req.body || {};
            if (!fileId) {
                req.ResponseBody = { status: 400, message: "File ID is required." };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            await MainDB.Update(
                "tblcloud_files",
                new _File(),
                [
                    { _id: new ObjectId(fileId), userId: new ObjectId(userid) },
                    { $set: { isHidden: 0, hiddenAt: null } },
                ]
            );

            req.ResponseBody = {
                status: 200,
                message: "File restored to Drive.",
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message || "Failed to restore file" };
            next();
        }
    };
}

export default new VaultController();
