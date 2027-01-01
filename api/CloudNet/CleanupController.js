import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { MainDB } from "../../config/Init.js";
import _File from "../../model/File.js";
import _Folder from "../../model/Folder.js";
import _Share from "../../model/Share.js";
import FileController from "./FileController.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.join(__dirname, "../../uploads");
const thumbDir = path.join(uploadDir, "thumbnails");
const cacheDir = path.join(uploadDir, "cache");

const DEFAULT_RETENTION_DAYS = 30;
const BATCH_LIMIT = 50;
const TELEGRAM_DELETE_BATCH_SIZE = 100;

let isCleanupRunning = false;

function isAuthorizedCronRequest(req) {
    const expectedSecret = process.env.CRON_SECRET;
    if (!expectedSecret) {
        return { ok: false, status: 503, message: "CRON_SECRET is not configured on the server" };
    }

    const authHeader = req.headers.authorization || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const providedSecret = String(
        req.headers["x-cron-secret"] || bearerToken || req.query.secret || ""
    );

    if (!providedSecret) {
        return { ok: false, status: 401, message: "Missing cron secret" };
    }

    const expectedHash = crypto.createHash("sha256").update(expectedSecret).digest();
    const providedHash = crypto.createHash("sha256").update(providedSecret).digest();
    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
        return { ok: false, status: 401, message: "Invalid cron secret" };
    }

    return { ok: true };
}

function removeLocalFileSafe(filePath) {
    if (fs.existsSync(filePath)) {
        try {
            fs.unlinkSync(filePath);
        } catch (_) {}
    }
}

class CleanupController {
    purgeExpiredTrash = async (req, res, next) => {
        const authCheck = isAuthorizedCronRequest(req);
        if (!authCheck.ok) {
            req.ResponseBody = { status: authCheck.status, message: authCheck.message };
            return next();
        }

        if (isCleanupRunning) {
            req.ResponseBody = {
                status: 200,
                message: "Trash cleanup already in progress",
                data: { skipped: true }
            };
            return next();
        }

        isCleanupRunning = true;
        const startedAt = Date.now();

        try {
            const parsedDays = Number(process.env.TRASH_RETENTION_DAYS);
            const retentionDays =
                Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : DEFAULT_RETENTION_DAYS;
            const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

            // 1. Fetch expired trashed files (excluding hidden vault files)
            const expiredFilesResp = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [
                    {
                        $match: {
                            isDeleted: 1,
                            isHidden: { $ne: 1 },
                            deletedAt: { $ne: null, $lte: cutoffDate }
                        }
                    },
                    { $sort: { deletedAt: 1 } },
                    { $limit: BATCH_LIMIT }
                ]
            );
            const expiredFiles = expiredFilesResp?.ResultData || [];

            let deletedFiles = 0;
            let telegramMessagesDeleted = 0;

            if (expiredFiles.length > 0) {
                // Group Telegram message IDs by userId so each user's session deletes only its own messages
                const msgIdsByUser = new Map();
                for (const fileItem of expiredFiles) {
                    const userKey = String(fileItem.userId);
                    if (!msgIdsByUser.has(userKey)) {
                        msgIdsByUser.set(userKey, []);
                    }
                    const userMsgIds = msgIdsByUser.get(userKey);

                    if (fileItem.isSplit && Array.isArray(fileItem.parts) && fileItem.parts.length > 0) {
                        for (const p of fileItem.parts) {
                            if (p.telegramMessageId && !userMsgIds.includes(p.telegramMessageId)) {
                                userMsgIds.push(p.telegramMessageId);
                            }
                        }
                    }
                    if (fileItem.telegramMessageId && !userMsgIds.includes(fileItem.telegramMessageId)) {
                        userMsgIds.push(fileItem.telegramMessageId);
                    }

                    // Clean up local thumbnail, cache, and uploaded file (if present)
                    removeLocalFileSafe(path.join(thumbDir, `${fileItem._id}.jpg`));
                    removeLocalFileSafe(path.join(cacheDir, `${fileItem._id}`));
                    if (typeof fileItem.url === "string" && fileItem.url.startsWith("/uploads/")) {
                        removeLocalFileSafe(path.join(uploadDir, path.basename(fileItem.url)));
                    }
                }

                // Delete Telegram messages per user (failures never block DB cleanup)
                for (const [userKey, msgIds] of msgIdsByUser.entries()) {
                    if (msgIds.length === 0) continue;
                    try {
                        const client = await FileController._getTelegramClient(userKey);
                        try {
                            for (let i = 0; i < msgIds.length; i += TELEGRAM_DELETE_BATCH_SIZE) {
                                const batch = msgIds.slice(i, i + TELEGRAM_DELETE_BATCH_SIZE);
                                await client.deleteMessages("me", batch, { revoke: true });
                                telegramMessagesDeleted += batch.length;
                            }
                        } finally {
                            await FileController._closeClient(client);
                        }
                    } catch (tgErr) {
                        console.error(
                            `[cleanup-trash] Telegram delete failed for user ${userKey}:`,
                            tgErr?.message || tgErr
                        );
                    }
                }

                const fileIds = expiredFiles.map((f) => f._id);
                await MainDB.DeleteMany(
                    "tblcloud_shares",
                    new _Share(),
                    { itemId: { $in: fileIds }, itemType: "file" }
                );
                await MainDB.DeleteMany(
                    "tblcloud_files",
                    new _File(),
                    { _id: { $in: fileIds } }
                );
                deletedFiles = fileIds.length;
            }

            // 2. Fetch expired trashed folders (oldest first, capped)
            const expiredFoldersResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [
                    {
                        $match: {
                            isDeleted: 1,
                            deletedAt: { $ne: null, $lte: cutoffDate }
                        }
                    },
                    { $sort: { deletedAt: 1 } },
                    { $limit: BATCH_LIMIT }
                ]
            );
            const expiredFolders = expiredFoldersResp?.ResultData || [];

            let deletedFolders = 0;
            if (expiredFolders.length > 0) {
                const folderIds = expiredFolders.map((f) => f._id);
                await MainDB.DeleteMany(
                    "tblcloud_shares",
                    new _Share(),
                    { itemId: { $in: folderIds }, itemType: "folder" }
                );
                await MainDB.DeleteMany(
                    "tblcloud_folders",
                    new _Folder(),
                    { _id: { $in: folderIds } }
                );
                deletedFolders = folderIds.length;
            }

            req.ResponseBody = {
                status: 200,
                message: "Trash cleanup completed",
                data: {
                    retentionDays,
                    cutoffDate: cutoffDate.toISOString(),
                    deletedFiles,
                    deletedFolders,
                    telegramMessagesDeleted,
                    durationMs: Date.now() - startedAt
                }
            };
            return next();
        } catch (error) {
            console.error("[cleanup-trash] Error:", error);
            req.ResponseBody = {
                status: 500,
                message: "Failed to clean up expired trash",
                err: error?.message || String(error)
            };
            return next();
        } finally {
            isCleanupRunning = false;
        }
    };
}

export default new CleanupController();
