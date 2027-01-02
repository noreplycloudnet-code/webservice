import { MainDB, Methods, Config } from "../../config/Init.js";
import _File from "../../model/File.js";
import _RecentFile from "../../model/RecentFile.js";
import _Folder from "../../model/Folder.js";
import _Share from "../../model/Share.js";
import ShareController from "./ShareController.js";
import { verifyVaultToken } from "./VaultController.js";
import _TelegramSession from "../../model/TelegramSession.js";
import _UploadSession from "../../model/UploadSession.js";
import { TelegramClient, Api, utils } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import { StringSession } from "telegram/sessions/index.js";
import { readBigIntFromBuffer, generateRandomBytes } from "telegram/Helpers.js";
import bigInt from "big-integer";
import fs from 'fs';
import path from 'path';
import { once } from 'events';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.join(__dirname, '../../uploads');
const thumbDir = path.join(uploadDir, 'thumbnails');
const cacheDir = path.join(uploadDir, 'cache');

export const uploadProgressMap = new Map();
const chunkedUploads = new Map(); // uploadId -> session metadata (0 bytes on disk)
const activeTelegramClients = new Map(); // userid -> { client, lastUsed }
const downloadSenderPools = new Map(); // `${userid}:${dcId}` -> { senders, rr, initPromise, lastUsed }

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
if (!fs.existsSync(thumbDir)) {
    fs.mkdirSync(thumbDir, { recursive: true });
}
if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
}

// Sweep leftover orphan .tmp_* files from crashed/restarted downloads on startup
try {
    const staleThreshold = Date.now() - 5 * 60 * 1000;
    for (const entry of fs.readdirSync(cacheDir)) {
        if (!entry.includes('.tmp_')) continue;
        const fullPath = path.join(cacheDir, entry);
        try {
            const st = fs.statSync(fullPath);
            if (st.isFile() && st.mtimeMs < staleThreshold) {
                fs.unlinkSync(fullPath);
            }
        } catch (_) {}
    }
} catch (_) {}

// Disconnect idle pooled clients & download sender pools after 15 minutes
setInterval(() => {
    const now = Date.now();
    for (const [poolKey, pool] of downloadSenderPools.entries()) {
        if (now - pool.lastUsed > 15 * 60 * 1000) {
            for (const s of pool.senders) {
                if (s && !s._isMainRef) {
                    try { s.disconnect(); } catch (_) {}
                }
            }
            downloadSenderPools.delete(poolKey);
        }
    }
    for (const [uid, item] of activeTelegramClients.entries()) {
        if (now - item.lastUsed > 15 * 60 * 1000) {
            try {
                item.client._destroyed = true;
                item.client.disconnect();
            } catch (_) {}
            activeTelegramClients.delete(uid);
        }
    }
}, 60 * 1000);

// 1.5 GB per chunk (3000 × 512 KB = 750 × 2 MB; under Telegram's 2000 MB single file limit)
const TELEGRAM_SAFE_CHUNK_SIZE = 1500 * 1024 * 1024;
const MT_PART_SIZE = 512 * 1024; // 512 KB — Telegram max MTProto part size
const HTTP_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB — fast, low-RAM, avoids Render 502/OOM timeouts
const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024; // Telegram uses SaveBigFilePart above 10 MB
const MT_UPLOAD_CONCURRENCY = 4; // Balanced for 512 MB RAM servers
const MT_SENDER_POOL_SIZE = 2; // 2 parallel MTProto TCP connections per session
const MT_DOWNLOAD_WORKERS = 4; // 4 concurrent 512 KB GetFile requests (~2 MB max RAM in flight)
const MT_DOWNLOAD_SENDERS = 3; // Up to 3 parallel TCP connections per DC for downloads
const STREAM_CHUNK_WINDOW = 4 * 1024 * 1024; // 4 MB per HTTP 206 Range chunk (YouTube-style streaming)
const STREAM_MAX_RANGE_BYTES = 16 * 1024 * 1024; // Cap explicit range requests at 16 MB
const DOWNLOAD_CHUNK_TIMEOUT_MS = 12000; // Fail fast if a single TCP chunk stalls
const DOWNLOAD_SENDER_CONNECT_TIMEOUT_MS = 6000;
const SOCKET_EMIT_INTERVAL_MS = 3000; // Frontend already tracks live progress locally; avoid flooding Render socket service
const MAX_LOCAL_CACHE_SIZE = 25 * 1024 * 1024; // Only cache files <= 25 MB locally to avoid ENOSPC

const lastSocketEmitMap = new Map(); // uploadId -> timestamp
const restoreSessionPromises = new Map(); // uploadId -> in-flight restore promise
const persistTimers = new Map(); // uploadId -> debounced MongoDB persist timer
const PERSIST_DEBOUNCE_MS = 10000;

function serializeSessionForDb(session) {
    return {
        uploadId: session.uploadId,
        userid: session.userid,
        effectiveOwnerId: session.effectiveOwnerId,
        parentFolderId: session.parentFolderId || null,
        name: session.name,
        mimetype: session.mimetype,
        size: session.size,
        isSplit: session.isSplit,
        totalParts: session.totalParts,
        parts: Array.from(session.parts.values()).map(p => ({
            partIndex: p.partIndex,
            partSize: p.partSize,
            partCaption: p.partCaption,
            isLarge: p.isLarge,
            fileId: p.fileId.toString(),
            mtPartCount: p.mtPartCount,
            uploadedParts: Array.from(p.uploadedParts),
            committed: !!p.committed,
            telegramMessageId: p.telegramMessageId || null
        })),
        uploadedBytes: session.uploadedBytes,
        canceled: !!session.canceled,
        lastActivity: new Date(session.lastActivity || Date.now())
    };
}

function hydrateSessionFromDb(doc, client = null) {
    const parts = new Map();
    for (const p of (doc.parts || [])) {
        parts.set(p.partIndex, {
            partIndex: p.partIndex,
            partSize: p.partSize,
            partCaption: p.partCaption,
            isLarge: p.isLarge,
            fileId: bigInt(String(p.fileId)),
            mtPartCount: p.mtPartCount,
            uploadedParts: new Set(p.uploadedParts || []),
            committed: !!p.committed,
            committing: false,
            commitPromise: null,
            telegramMessageId: p.telegramMessageId || null
        });
    }
    return {
        _dbId: doc._id,
        uploadId: doc.uploadId,
        userid: String(doc.userid),
        effectiveOwnerId: String(doc.effectiveOwnerId),
        parentFolderId: doc.parentFolderId || null,
        name: doc.name,
        mimetype: doc.mimetype || 'application/octet-stream',
        size: Number(doc.size),
        isSplit: !!doc.isSplit,
        totalParts: Number(doc.totalParts || 1),
        parts,
        uploadedBytes: Number(doc.uploadedBytes || 0),
        canceled: !!doc.canceled,
        client,
        senders: [],
        senderRr: 0,
        senderPoolPromise: null,
        lastActivity: doc.lastActivity ? new Date(doc.lastActivity).getTime() : Date.now()
    };
}

async function persistUploadSession(session) {
    const timer = persistTimers.get(session.uploadId);
    if (timer) {
        clearTimeout(timer);
        persistTimers.delete(session.uploadId);
    }
    try {
        const data = serializeSessionForDb(session);
        if (session._dbId) {
            await MainDB.Update("tblcloud_uploadsessions", new _UploadSession(), [{ _id: session._dbId }, data]);
        } else {
            await MainDB.Update("tblcloud_uploadsessions", new _UploadSession(), [{ uploadId: session.uploadId }, data]);
        }
    } catch (e) {
        console.error("Failed to persist upload session:", e?.message || e);
    }
}

function schedulePersistUploadSession(session) {
    if (!session || persistTimers.has(session.uploadId)) return;
    const timer = setTimeout(() => {
        persistTimers.delete(session.uploadId);
        if (chunkedUploads.has(session.uploadId) && !session.canceled) {
            persistUploadSession(session);
        }
    }, PERSIST_DEBOUNCE_MS);
    persistTimers.set(session.uploadId, timer);
}

async function deletePersistedUploadSession(uploadId) {
    const timer = persistTimers.get(uploadId);
    if (timer) {
        clearTimeout(timer);
        persistTimers.delete(uploadId);
    }
    try {
        await MainDB.Delete("tblcloud_uploadsessions", new _UploadSession(), { uploadId });
    } catch (_) {}
}

// Clean up abandoned chunked upload sessions after 2 hours
setInterval(async () => {
    const now = Date.now();
    for (const [id, session] of chunkedUploads.entries()) {
        if (now - session.lastActivity > 2 * 60 * 60 * 1000) {
            chunkedUploads.delete(id);
            uploadProgressMap.delete(id);
            lastSocketEmitMap.delete(id);
            await cleanupSessionSenders(session);
            await deletePersistedUploadSession(id);
            const msgIds = Array.from(session.parts.values())
                .map(p => p.telegramMessageId)
                .filter(Boolean);
            if (msgIds.length > 0 && session.client && !session.client._destroyed) {
                try {
                    await session.client.deleteMessages("me", msgIds, { revoke: true });
                } catch (_) {}
            }
        }
    }
}, 5 * 60 * 1000);

async function cleanupSessionSenders(session) {
    if (!session || !Array.isArray(session.senders) || session.senders.length === 0) return;
    const senders = session.senders;
    session.senders = [];
    for (const sender of senders) {
        if (sender && sender !== session.client?._sender) {
            try {
                await sender.disconnect();
            } catch (_) {}
        }
    }
}

function emitSocketUpdate(data, force = false) {
    try {
        const uploadId = data.uploadId;
        if (uploadId && !force && data.status === 'uploading') {
            const now = Date.now();
            const last = lastSocketEmitMap.get(uploadId) || 0;
            if (now - last < SOCKET_EMIT_INTERVAL_MS) return;
            lastSocketEmitMap.set(uploadId, now);
        } else if (uploadId && data.status !== 'uploading') {
            lastSocketEmitMap.delete(uploadId);
        }

        const payload = JSON.stringify({ event: 'upload-progress', uploadId, data });
        const socketUrl = (Config.socketurl).replace(/\/+$/, '');
        fetch(`${socketUrl}/api/broadcast`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload
        }).catch(() => {});
    } catch (_) {}
}

function createChunkSlice(sourcePath, destPath, start, end) {
    return new Promise((resolve, reject) => {
        const readStream = fs.createReadStream(sourcePath, { start, end });
        const writeStream = fs.createWriteStream(destPath);
        readStream.pipe(writeStream);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        readStream.on('error', reject);
    });
}

const TELEGRAM_REVOKED_PATTERNS = [
    "SESSION_REVOKED",
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "SESSION_EXPIRED",
    "AUTH_KEY_DUPLICATED",
    "USER_DEACTIVATED",
    "USER_DEACTIVATED_BAN"
];

function isTelegramSessionRevokedError(err) {
    const text = String(err?.errorMessage || err?.message || err || "").toUpperCase();
    return TELEGRAM_REVOKED_PATTERNS.some(code => text.includes(code));
}

function getRevokedTelegramResponse() {
    return {
        status: 428,
        code: "TELEGRAM_SESSION_REVOKED",
        telegramConnected: false,
        message: "Your Telegram session was terminated or expired. Please verify your Telegram number with OTP to reconnect."
    };
}

function isValidCachedFile(filePath, expectedSize) {
    try {
        if (!fs.existsSync(filePath)) return false;
        if (!expectedSize || expectedSize <= 0) return true;
        const stats = fs.statSync(filePath);
        return stats.size === Number(expectedSize);
    } catch {
        return false;
    }
}

class FileController {

    async _uploadToTelegramWithSplitting(client, originalFileName, savePath, uploadId, fileIndex = 0, totalFiles = 1) {
        const stats = fs.statSync(savePath);
        const fileSize = stats.size;

        if (fileSize === 0) {
            throw new Error(`File '${originalFileName}' is empty (0 bytes). Empty files cannot be uploaded to Telegram.`);
        }

        const isSplit = fileSize > TELEGRAM_SAFE_CHUNK_SIZE;
        const totalParts = isSplit ? Math.ceil(fileSize / TELEGRAM_SAFE_CHUNK_SIZE) : 1;
        const uploadedParts = [];

        try {
            for (let partIndex = 1; partIndex <= totalParts; partIndex++) {
                let partPath = savePath;
                let partSize = fileSize;
                let partCaption = originalFileName;
                let isTempPart = false;

                if (isSplit) {
                    const start = (partIndex - 1) * TELEGRAM_SAFE_CHUNK_SIZE;
                    const end = Math.min(fileSize - 1, partIndex * TELEGRAM_SAFE_CHUNK_SIZE - 1);
                    partSize = end - start + 1;
                    partPath = `${savePath}.part_${partIndex}`;
                    partCaption = `${originalFileName}.part${partIndex}`;
                    isTempPart = true;

                    // Slice this chunk to a temporary file
                    await createChunkSlice(savePath, partPath, start, end);
                }

                try {
                    const customFile = new CustomFile(partCaption, partSize, partPath);

                    const tgRes = await client.sendFile("me", {
                        file: customFile,
                        caption: isSplit ? `${originalFileName} (Part ${partIndex}/${totalParts})` : originalFileName,
                        forceDocument: true,
                        workers: MT_UPLOAD_CONCURRENCY,
                        progressCallback: (partProgress) => {
                            if (uploadId) {
                                const tracker = uploadProgressMap.get(uploadId);
                                if (tracker && tracker.canceled) {
                                    throw new Error("USER_CANCELED");
                                }
                                const currentPartProgress = (partIndex - 1 + partProgress) / totalParts;
                                const overallProgress = Math.min(99, Math.round(((fileIndex + currentPartProgress) / totalFiles) * 100));
                                uploadProgressMap.set(uploadId, {
                                    progress: overallProgress,
                                    stage: 'telegram',
                                    fileName: isSplit ? `${originalFileName} (Part ${partIndex}/${totalParts})` : originalFileName
                                });
                                emitSocketUpdate({
                                    uploadId,
                                    progress: overallProgress,
                                    stage: 'telegram',
                                    fileName: isSplit ? `${originalFileName} (Part ${partIndex}/${totalParts})` : originalFileName,
                                    status: 'uploading'
                                });
                            }
                        }
                    });

                    uploadedParts.push({
                        partIndex,
                        totalParts,
                        telegramMessageId: tgRes.id,
                        size: partSize
                    });
                } finally {
                    if (isTempPart && fs.existsSync(partPath)) {
                        try { fs.unlinkSync(partPath); } catch (_) {}
                    }
                }
            }

            return {
                isSplit,
                totalParts,
                parts: uploadedParts,
                primaryMessageId: uploadedParts[0].telegramMessageId
            };
        } catch (err) {
            // Clean up any uploaded parts in Telegram if an error or cancel occurred
            if (uploadedParts.length > 0) {
                try {
                    const msgIds = uploadedParts.map(p => p.telegramMessageId);
                    await client.deleteMessages("me", msgIds, { revoke: true });
                } catch (_) {}
            }
            throw err;
        }
    }

    async _closeClient(client) {
        if (!client) return;
        // Keep pooled clients alive for instant reuse across requests
        for (const item of activeTelegramClients.values()) {
            if (item.client === client) return;
        }
        try {
            client._destroyed = true;
            await client.destroy();
        } catch (e) {
            try {
                await client.disconnect();
            } catch (_) {}
        }
    }

    async _invalidateTelegramSession(userid) {
        if (!userid) return;
        const uidStr = String(userid);
        const prefix = `${uidStr}:`;
        for (const [poolKey, pool] of downloadSenderPools.entries()) {
            if (poolKey.startsWith(prefix)) {
                for (const s of pool.senders) {
                    if (s && !s._isMainRef) {
                        try { s.disconnect(); } catch (_) {}
                    }
                }
                downloadSenderPools.delete(poolKey);
            }
        }
        const existing = activeTelegramClients.get(uidStr);
        if (existing) {
            activeTelegramClients.delete(uidStr);
            try {
                existing.client._destroyed = true;
                await existing.client.destroy();
            } catch (_) {
                try { await existing.client.disconnect(); } catch (__) {}
            }
        }
        try {
            const ObjectId = Methods.getObjectId();
            await MainDB.Update(
                "tblcloud_telegramsession",
                new _TelegramSession(),
                [{ userid: new ObjectId(uidStr) }, { $set: { status: 0 } }]
            );
        } catch (e) {
            console.error("Failed to mark Telegram session inactive:", e?.message || e);
        }
    }

    async _getTelegramClient(userid) {
        const uidStr = String(userid);
        const existing = activeTelegramClients.get(uidStr);
        if (existing && existing.client && !existing.client._destroyed && existing.client.connected) {
            existing.lastUsed = Date.now();
            return existing.client;
        }

        const client = await this._createTelegramClient(userid);
        activeTelegramClients.set(uidStr, { client, lastUsed: Date.now() });
        return client;
    }

    async _createTelegramClient(userid) {
        const ObjectId = Methods.getObjectId();
        const sessionRecord = await MainDB.getmenual("tblcloud_telegramsession", new _TelegramSession(), [{ $match: { userid: new ObjectId(userid), status: 1 } }]);
        
        if (!sessionRecord || !sessionRecord.ResultData || sessionRecord.ResultData.length === 0) {
            throw new Error("Telegram account not linked or session expired. Please log in with Telegram again.");
        }

        const encryptedSession = sessionRecord.ResultData[0].sessionString;
        const parts = encryptedSession.split('.');
        const sessionStringText = parts.length > 1 ? Methods.decryptData(parts[0], parts[1]) : encryptedSession; 

        if (!sessionStringText || typeof sessionStringText !== 'string') {
            throw new Error("Telegram session is invalid or expired. Please re-login with Telegram.");
        }

        const stringSession = new StringSession(sessionStringText);
        const client = new TelegramClient(stringSession, Config.TelegramApiId, Config.TelegramApiHash, {
            connectionRetries: 3,
            autoReconnect: false,
        });
        client.setLogLevel("none");
        client._errorHandler = () => {};
        
        await client.connect();
        return client;
    }

    uploadFile = async (req, res, next) => {
        let client = null;
        const body = req.body || {};
        const uploadId = body.uploadId || req.headers['upload-id'];
        try {
            const userid = req.headers['uid'];
            const parentFolderId = body.parentFolderId === 'null' ? null : body.parentFolderId;
            const ObjectId = Methods.getObjectId();

            if (!req.files || Object.keys(req.files).length === 0) {
                return res.json({ status: 400, message: "No files were uploaded." });
            }

            // Check upload permission if uploading into a shared folder
            let effectiveOwnerId = userid;
            if (parentFolderId) {
                const parentFolderResp = await MainDB.getmenual('tblcloud_folders', new _Folder(), [{
                    $match: { _id: new ObjectId(parentFolderId), isDeleted: 0 }
                }]);
                if (parentFolderResp.ResultData && parentFolderResp.ResultData.length > 0) {
                    const parentFolder = parentFolderResp.ResultData[0];
                    if (parentFolder.userId?.toString() !== userid.toString()) {
                        const folderPerms = await ShareController._getFolderSharePermissions(parentFolderId, userid);
                        if (!folderPerms || folderPerms.canUpload !== true) {
                            return res.status(403).json({ status: 403, message: "Upload permission has not been granted for this shared folder." });
                        }
                        effectiveOwnerId = parentFolder.userId;
                    }
                }
            }

            if (uploadId) {
                uploadProgressMap.set(uploadId, { progress: 0, stage: 'preparing', status: 'preparing' });
            }

            // Initialize Telegram client for the authenticated user
            client = await this._getTelegramClient(userid);

            // express-fileupload can send a single object or an array
            let files = req.files.files;
            if (!Array.isArray(files)) {
                files = [files];
            }

            let savedFiles = [];

            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const uniqueName = `${Date.now()}-${uuidv4()}-${file.name.replace(/\s+/g, '_')}`;
                const savePath = path.join(uploadDir, uniqueName);

                // Temporarily save file locally for Telegram dispatch
                await file.mv(savePath);

                try {
                    const uploadResult = await this._uploadToTelegramWithSplitting(client, file.name, savePath, uploadId, i, files.length);

                    const fileData = {
                        name: file.name,
                        originalName: file.name,
                        mimetype: file.mimetype,
                        size: file.size,
                        url: `/uploads/${uniqueName}`,
                        telegramMessageId: uploadResult.primaryMessageId,
                        isSplit: uploadResult.isSplit,
                        totalParts: uploadResult.totalParts,
                        parts: uploadResult.parts,
                        parentFolderId: parentFolderId ? new ObjectId(parentFolderId) : null,
                        userId: new ObjectId(effectiveOwnerId),
                        uploadedByUserId: new ObjectId(userid),
                        isDeleted: 0,
                        isStarred: 0
                    };

                    const dbRes = await MainDB.executedata('i', new _File(), 'tblcloud_files', fileData, false);
                    if (dbRes.status === 200) {
                        savedFiles.push(dbRes.data);
                        // 1. Cache full file locally only if small (<= 25 MB) to prevent ENOSPC
                        if (file.size <= MAX_LOCAL_CACHE_SIZE) {
                            try {
                                fs.copyFileSync(savePath, path.join(cacheDir, `${dbRes.data._id}`));
                            } catch (e) {
                                console.error("Failed to cache full file:", e);
                            }
                        }
                        // 2. Cache thumbnail locally if image for instant rendering
                        if (file.mimetype?.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/i.test(file.name)) {
                            try {
                                fs.copyFileSync(savePath, path.join(thumbDir, `${dbRes.data._id}.jpg`));
                            } catch (e) {
                                console.error("Failed to cache thumbnail:", e);
                            }
                        }
                    }
                } finally {
                    // Always clean up local temporary file immediately so nothing is retained in uploads/
                    if (fs.existsSync(savePath)) {
                        try {
                            fs.unlinkSync(savePath);
                        } catch (e) {
                            console.error("Failed to delete temp file:", e);
                        }
                    }
                }
            }

            if (uploadId) {
                uploadProgressMap.set(uploadId, { progress: 100, stage: 'completed' });
                emitSocketUpdate({
                    uploadId,
                    progress: 100,
                    stage: 'completed',
                    status: 'completed'
                });
                setTimeout(() => uploadProgressMap.delete(uploadId), 30000);
            }

            req.ResponseBody = { status: 200, message: "Files uploaded successfully to your Telegram Saved Messages", data: savedFiles };
            next();
        } catch (error) {
            console.error("Upload error:", error?.message || error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                const revokedResp = getRevokedTelegramResponse();
                if (uploadId) {
                    emitSocketUpdate({ uploadId, status: 'failed', error: revokedResp.message, code: revokedResp.code });
                }
                req.ResponseBody = revokedResp;
                return next();
            }
            const errStr = error?.message || "";
            const isTgMissing = errStr.includes("Telegram account not linked") || errStr.includes("session expired");
            const isPartsError = errStr.includes("FILE_PARTS_INVALID");
            let message = error.message;
            if (isPartsError) {
                message = "Failed to upload file to Telegram: Invalid file parts or unsupported file size. Please ensure the file is not empty and is under 2GB.";
            }
            if (uploadId) {
                emitSocketUpdate({
                    uploadId,
                    status: 'failed',
                    error: message
                });
            }
            req.ResponseBody = { 
                status: (isTgMissing || isPartsError) ? 400 : 500, 
                message,
                telegramConnected: !isTgMissing 
            };
            next();
        } finally {
            await this._closeClient(client);
        }
    };

    uploadFolder = async (req, res, next) => {
        let client = null;
        const body = req.body || {};
        const uploadId = body.uploadId || req.headers['upload-id'];
        try {
            const userid = req.headers['uid'];
            if (uploadId) {
                uploadProgressMap.set(uploadId, { progress: 0, stage: 'preparing' });
            }
            let currentParentFolderId = body.parentFolderId === 'null' ? null : body.parentFolderId;
            let effectiveOwnerId = userid;
            if (currentParentFolderId) {
                const parentFolderResp = await MainDB.getmenual('tblcloud_folders', new _Folder(), [{
                    $match: { _id: new ObjectId(currentParentFolderId), isDeleted: 0 }
                }]);
                if (parentFolderResp.ResultData && parentFolderResp.ResultData.length > 0) {
                    const parentFolder = parentFolderResp.ResultData[0];
                    if (parentFolder.userId?.toString() !== userid.toString()) {
                        const folderPerms = await ShareController._getFolderSharePermissions(currentParentFolderId, userid);
                        if (!folderPerms || folderPerms.canUpload !== true) {
                            return res.status(403).json({ status: 403, message: "Upload permission has not been granted for this shared folder." });
                        }
                        effectiveOwnerId = parentFolder.userId;
                    }
                }
            }
            const paths = JSON.parse(body.paths || '[]');
            const ObjectId = Methods.getObjectId();

            if (!req.files || Object.keys(req.files).length === 0) {
                req.ResponseBody = { status: 400, message: "No files were uploaded." };
                return next();
            }
            
            client = await this._getTelegramClient(userid);

            let files = req.files.files;
            if (!Array.isArray(files)) {
                files = [files];
            }

            let folderCache = {};

            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                const relativePath = paths[i];

                const parts = relativePath.split('/');
                const filename = parts.pop();

                let targetParentId = currentParentFolderId;
                let currentPathBuild = '';

                for (const folderName of parts) {
                    currentPathBuild += `/${folderName}`;
                    const cacheKey = `${targetParentId}-${currentPathBuild}`;

                    if (folderCache[cacheKey]) {
                        targetParentId = folderCache[cacheKey];
                    } else {
                        const pipeline = [{
                            $match: {
                                name: folderName,
                                parentFolderId: targetParentId ? new ObjectId(targetParentId) : null,
                                userId: new ObjectId(userid),
                                isDeleted: 0
                            }
                        }];
                        const existingFolder = await MainDB.getmenual('tblcloud_folders', new _Folder(), pipeline);

                        if (existingFolder.ResultData && existingFolder.ResultData.length > 0) {
                            targetParentId = existingFolder.ResultData[0]._id;
                            folderCache[cacheKey] = targetParentId;
                        } else {
                            const folderData = {
                                name: folderName,
                                parentFolderId: targetParentId ? new ObjectId(targetParentId) : null,
                                userId: new ObjectId(userid)
                            };
                            const dbRes = await MainDB.executedata('i', new _Folder(), 'tblcloud_folders', folderData, false);
                            if (dbRes.status === 200) {
                                targetParentId = dbRes.data._id;
                                folderCache[cacheKey] = targetParentId;
                            }
                        }
                    }
                }

                const uniqueName = `${Date.now()}-${uuidv4()}-${file.name.replace(/\s+/g, '_')}`;
                const savePath = path.join(uploadDir, uniqueName);
                await file.mv(savePath);

                try {
                    const uploadResult = await this._uploadToTelegramWithSplitting(client, filename, savePath, uploadId, i, files.length);

                    const fileData = {
                        name: filename,
                        originalName: filename,
                        mimetype: file.mimetype,
                        size: file.size,
                        url: `/uploads/${uniqueName}`,
                        telegramMessageId: uploadResult.primaryMessageId,
                        isSplit: uploadResult.isSplit,
                        totalParts: uploadResult.totalParts,
                        parts: uploadResult.parts,
                        parentFolderId: targetParentId ? new ObjectId(targetParentId) : null,
                        userId: new ObjectId(userid),
                        isDeleted: 0,
                        isStarred: 0
                    };

                    const dbRes = await MainDB.executedata('i', new _File(), 'tblcloud_files', fileData, false);
                    if (dbRes.status === 200) {
                        if (file.size <= MAX_LOCAL_CACHE_SIZE) {
                            try {
                                fs.copyFileSync(savePath, path.join(cacheDir, `${dbRes.data._id}`));
                            } catch (e) {}
                        }
                        if (file.mimetype?.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/i.test(filename)) {
                            try {
                                fs.copyFileSync(savePath, path.join(thumbDir, `${dbRes.data._id}.jpg`));
                            } catch (e) {
                                console.error("Failed to cache thumbnail:", e);
                            }
                        }
                    }
                } finally {
                    if (fs.existsSync(savePath)) {
                        try {
                            fs.unlinkSync(savePath);
                        } catch (e) {
                            console.error("Failed to delete temp file:", e);
                        }
                    }
                }
            }

            if (uploadId) {
                uploadProgressMap.set(uploadId, { progress: 100, stage: 'completed' });
                emitSocketUpdate({
                    uploadId,
                    progress: 100,
                    stage: 'completed',
                    status: 'completed'
                });
                setTimeout(() => uploadProgressMap.delete(uploadId), 30000);
            }

            req.ResponseBody = { status: 200, message: "Folder uploaded successfully to your Telegram Saved Messages" };
            next();
        } catch (error) {
            console.error("Upload folder error:", error?.message || error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                const revokedResp = getRevokedTelegramResponse();
                if (uploadId) {
                    emitSocketUpdate({ uploadId, status: 'failed', error: revokedResp.message, code: revokedResp.code });
                }
                req.ResponseBody = revokedResp;
                return next();
            }
            const errStr = error?.message || "";
            const isTgMissing = errStr.includes("Telegram account not linked") || errStr.includes("session expired");
            const isPartsError = errStr.includes("FILE_PARTS_INVALID");
            let message = error.message;
            if (isPartsError) {
                message = "Failed to upload folder contents to Telegram: Invalid file parts or unsupported file size.";
            }
            if (uploadId) {
                emitSocketUpdate({
                    uploadId,
                    status: 'failed',
                    error: message
                });
            }
            req.ResponseBody = { 
                status: (isTgMissing || isPartsError) ? 400 : 500, 
                message,
                telegramConnected: !isTgMissing 
            };
            next();
        } finally {
            await this._closeClient(client);
        }
    };

    viewFile = async (req, res, next) => {
        let client = null;
        let tempCachePath = null;
        let cacheWriteStream = null;
        const isAbortedRef = { aborted: false };
        const onClose = () => {
            if (!res.writableEnded) {
                isAbortedRef.aborted = true;
            }
        };
        req.on('close', onClose);

        try {
            const { fileId } = req.params;
            const isThumb = req.query.thumb === '1' || req.query.thumb === 'true';

            // 1. FAST LOCAL DISK CACHE
            const thumbPath = path.join(thumbDir, `${fileId}.jpg`);
            const cachePath = path.join(cacheDir, `${fileId}`);

            const ObjectId = Methods.getObjectId();
            let pipeline = [{ $match: { _id: new ObjectId(fileId) } }];
            let fileRec = await MainDB.getmenual('tblcloud_files', new _File(), pipeline);

            if (!fileRec || !fileRec.ResultData || fileRec.ResultData.length === 0) {
                try {
                    pipeline = [{ $match: { _id: fileId } }];
                    fileRec = await MainDB.getmenual('tblcloud_files', new _File(), pipeline);
                } catch (_) {}
            }

            if (!fileRec || !fileRec.ResultData || fileRec.ResultData.length === 0) {
                if (fs.existsSync(uploadDir)) {
                    const localFiles = fs.readdirSync(uploadDir);
                    const matched = localFiles.find(f => f.includes(fileId));
                    if (matched) {
                        return res.sendFile(path.join(uploadDir, matched));
                    }
                }
                return res.status(404).send("File not found");
            }

            const fileData = fileRec.ResultData[0];

            // Protect hidden vault files — require valid vaultToken matching the owner
            if (fileData.isHidden === 1) {
                const vToken = req.headers['x-vault-token'] || req.query.vaultToken;
                if (!verifyVaultToken(vToken, fileData.userId?.toString())) {
                    return res.status(403).send("Hidden file requires vault unlock");
                }
            }

            // If thumbnail requested and exists on disk, serve instantly (< 10ms)
            if (isThumb && fs.existsSync(thumbPath)) {
                res.setHeader('Cache-Control', fileData.isHidden === 1 ? 'private, max-age=300' : 'public, max-age=31536000, immutable');
                res.setHeader('Content-Type', 'image/jpeg');
                return res.sendFile(thumbPath);
            }
            const fileName = fileData.name || `${fileId}`;
            const ext = path.extname(fileName).toLowerCase();
            let contentType = fileData.mimetype;

            if (!contentType || contentType === 'application/octet-stream') {
                if (ext === '.pdf') contentType = 'application/pdf';
                else if (['.jpg', '.jpeg'].includes(ext)) contentType = 'image/jpeg';
                else if (ext === '.png') contentType = 'image/png';
                else if (ext === '.webp') contentType = 'image/webp';
                else if (ext === '.gif') contentType = 'image/gif';
                else if (ext === '.svg') contentType = 'image/svg+xml';
                else if (['.mp4', '.m4v'].includes(ext)) contentType = 'video/mp4';
                else if (ext === '.webm') contentType = 'video/webm';
                else if (ext === '.mkv') contentType = 'video/x-matroska';
                else if (ext === '.mov') contentType = 'video/mp4';
                else if (ext === '.avi') contentType = 'video/x-msvideo';
                else if (ext === '.mp3') contentType = 'audio/mpeg';
                else if (ext === '.m4a') contentType = 'audio/mp4';
                else if (ext === '.wav') contentType = 'audio/wav';
                else if (ext === '.ogg') contentType = 'audio/ogg';
                else if (ext === '.flac') contentType = 'audio/flac';
                else if (['.txt', '.log'].includes(ext)) contentType = 'text/plain';
                else if (ext === '.html') contentType = 'text/html';
                else contentType = 'application/octet-stream';
            }

            // 2. Full file cached on disk (Express sendFile supports HTTP 206 Range automatically)
            if (!isThumb && fs.existsSync(cachePath)) {
                if (isValidCachedFile(cachePath, fileData.size)) {
                    res.setHeader('Cache-Control', fileData.isHidden === 1 ? 'private, max-age=300' : 'public, max-age=31536000, immutable');
                    res.setHeader('Content-Type', contentType);
                    res.setHeader('Accept-Ranges', 'bytes');
                    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                    return res.sendFile(cachePath);
                } else {
                    try { fs.unlinkSync(cachePath); } catch (_) {}
                }
            }

            if (fileData.telegramMessageId) {
                const userid = req.headers['uid'] || fileData.userId?.toString();
                try {
                    client = await this._getTelegramClient(userid);
                } catch (clientErr) {
                    console.error("Failed to get Telegram client:", clientErr.message);
                    if (fs.existsSync(thumbPath)) {
                        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                        res.setHeader('Content-Type', 'image/jpeg');
                        return res.sendFile(thumbPath);
                    }
                    return res.status(500).send("Telegram connection failed: " + clientErr.message);
                }

                if (isThumb) {
                    let msg = null;
                    try {
                        const messages = await client.getMessages("me", { ids: [fileData.telegramMessageId] });
                        if (messages && messages.length > 0 && messages[0]) {
                            msg = messages[0];
                        }
                    } catch (getMsgErr) {
                        console.error("Failed to get Telegram message:", getMsgErr.message);
                    }

                    if (!msg) {
                        if (fs.existsSync(thumbPath)) {
                            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                            res.setHeader('Content-Type', 'image/jpeg');
                            return res.sendFile(thumbPath);
                        }
                        return res.status(404).send("File not found on Telegram");
                    }

                    let thumbBuf = null;
                    try {
                        thumbBuf = await client.downloadMedia(msg, { thumb: 1 });
                    } catch (_) {
                        try {
                            thumbBuf = await client.downloadMedia(msg, { thumb: -1 });
                        } catch (_) {}
                    }

                    if (!thumbBuf && (fileData.mimetype?.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/i.test(fileData.name)) && (fileData.size || 0) < 15 * 1024 * 1024) {
                        try {
                            thumbBuf = await client.downloadMedia(msg, {});
                        } catch (_) {}
                    }

                    if (thumbBuf && thumbBuf.length > 0) {
                        try {
                            // Only store thumbnails in thumbDir — never overwrite full-resolution cachePath!
                            fs.writeFileSync(thumbPath, thumbBuf);
                        } catch (e) {}
                        res.setHeader('Cache-Control', fileData.isHidden === 1 ? 'private, max-age=300' : 'public, max-age=31536000, immutable');
                        res.setHeader('Content-Type', 'image/jpeg');
                        return res.send(thumbBuf);
                    } else {
                        return res.status(404).send("Thumbnail not available");
                    }
                }

                // --- Full file / Chunked HTTP 206 Range Streaming (original quality, zero full-file buffering) ---
                const totalSize = Number(fileData.size) || 0;
                const rangeHeader = req.headers.range;
                const isSplit = Boolean(fileData.isSplit && Array.isArray(fileData.parts) && fileData.parts.length > 0);

                // Parse HTTP Range header when provided (e.g. Chrome video/audio seeking & chunk buffering)
                if (rangeHeader && totalSize > 0) {
                    const parsedRange = this._parseHttpRange(rangeHeader, totalSize);
                    if (!parsedRange) {
                        res.setHeader('Content-Range', `bytes */${totalSize}`);
                        return res.status(416).end();
                    }
                    const { start, end } = parsedRange;
                    const chunkLength = end - start + 1;

                    res.status(206);
                    res.setHeader('Content-Type', contentType);
                    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                    res.setHeader('Accept-Ranges', 'bytes');
                    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
                    res.setHeader('Content-Length', chunkLength);
                    res.setHeader('X-Accel-Buffering', 'no');
                    res.setHeader('Cache-Control', fileData.isHidden === 1 ? 'private, max-age=300' : 'public, max-age=3600');
                    if (typeof res.flushHeaders === 'function') res.flushHeaders();

                    if (isSplit) {
                        const sortedParts = [...fileData.parts].sort((a, b) => a.partIndex - b.partIndex);
                        // Determine which split parts overlap [start, end]
                        let cursor = 0;
                        const neededParts = [];
                        for (const part of sortedParts) {
                            const partSize = Number(part.size) || 0;
                            const partStart = cursor;
                            const partEnd = cursor + partSize - 1;
                            cursor += partSize;
                            if (partEnd < start || partStart > end) continue;
                            neededParts.push({
                                part,
                                localStart: Math.max(0, start - partStart),
                                localEnd: Math.min(partSize - 1, end - partStart)
                            });
                        }

                        const msgIds = neededParts.map(n => n.part.telegramMessageId).filter(Boolean);
                        const messages = await client.getMessages("me", { ids: msgIds });
                        const msgMap = new Map();
                        for (const m of (messages || [])) {
                            if (m && m.id) msgMap.set(m.id, m);
                        }

                        for (const item of neededParts) {
                            if (isAbortedRef.aborted || res.destroyed) break;
                            const pMsg = msgMap.get(item.part.telegramMessageId);
                            if (!pMsg) continue;
                            const ok = await this._streamTelegramRange(
                                client,
                                pMsg,
                                item.localStart,
                                item.localEnd,
                                res,
                                isAbortedRef,
                                userid,
                                { name: `${fileName} [part ${item.part.partIndex}]`, size: item.part.size }
                            );
                            if (!ok) break;
                        }
                    } else {
                        const messages = await client.getMessages("me", { ids: [fileData.telegramMessageId] });
                        const msg = messages?.[0];
                        if (!msg) {
                            if (!res.writableEnded) res.end();
                            return;
                        }
                        await this._streamTelegramRange(
                            client,
                            msg,
                            start,
                            end,
                            res,
                            isAbortedRef,
                            userid,
                            { name: fileName, size: totalSize }
                        );
                    }

                    if (!res.writableEnded) res.end();
                    return;
                }

                // Non-Range request (images, PDFs, or initial probe): stream with parallel workers
                if (isSplit) {
                    const sortedParts = [...fileData.parts].sort((a, b) => a.partIndex - b.partIndex);
                    const msgIds = sortedParts.map(p => p.telegramMessageId).filter(Boolean);
                    const messages = await client.getMessages("me", { ids: msgIds });
                    const msgMap = new Map();
                    for (const m of (messages || [])) {
                        if (m && m.id) msgMap.set(m.id, m);
                    }

                    res.setHeader('Content-Type', contentType);
                    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                    res.setHeader('Accept-Ranges', 'bytes');
                    res.setHeader('X-Accel-Buffering', 'no');
                    if (totalSize > 0) res.setHeader('Content-Length', totalSize);
                    if (typeof res.flushHeaders === 'function') res.flushHeaders();

                    for (const part of sortedParts) {
                        if (isAbortedRef.aborted || res.destroyed) break;
                        const pMsg = msgMap.get(part.telegramMessageId);
                        if (!pMsg) continue;
                        const ok = await this._streamTelegramMessage(client, pMsg, res, isAbortedRef, null, null, userid, { name: `${fileName} (part ${part.partIndex})`, size: part.size });
                        if (!ok) break;
                    }
                    if (!res.writableEnded) res.end();
                    return;
                }

                const messages = await client.getMessages("me", { ids: [fileData.telegramMessageId] });
                const msg = messages?.[0];
                if (!msg) {
                    return res.status(404).send("File not found on Telegram");
                }

                const shouldCache = totalSize > 0 && totalSize <= MAX_LOCAL_CACHE_SIZE && fileData.isHidden !== 1;
                let writtenBytes = 0;
                if (shouldCache) {
                    tempCachePath = `${cachePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                    try {
                        cacheWriteStream = fs.createWriteStream(tempCachePath);
                        cacheWriteStream.on('error', () => { cacheWriteStream = null; });
                    } catch (_) {
                        cacheWriteStream = null;
                        tempCachePath = null;
                    }
                }

                res.setHeader('Content-Type', contentType);
                res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(fileName)}"`);
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('X-Accel-Buffering', 'no');
                res.setHeader('Cache-Control', fileData.isHidden === 1 ? 'private, max-age=300' : 'public, max-age=31536000, immutable');
                if (totalSize > 0) res.setHeader('Content-Length', totalSize);
                if (typeof res.flushHeaders === 'function') res.flushHeaders();

                const completed = await this._streamTelegramMessage(
                    client,
                    msg,
                    res,
                    isAbortedRef,
                    cacheWriteStream,
                    (n) => { writtenBytes += n; },
                    userid,
                    { name: fileName, size: totalSize }
                );

                if (cacheWriteStream) {
                    const streamToClose = cacheWriteStream;
                    const tmpPath = tempCachePath;
                    cacheWriteStream = null;
                    tempCachePath = null;
                    await new Promise(resolve => streamToClose.end(resolve));
                    if (completed && writtenBytes === totalSize) {
                        try { fs.renameSync(tmpPath, cachePath); } catch (_) {
                            try { fs.unlinkSync(tmpPath); } catch (__) {}
                        }
                    } else {
                        try { fs.unlinkSync(tmpPath); } catch (_) {}
                    }
                }

                if (!res.writableEnded) res.end();
                return;
            } else {
                const absolutePath = path.join(__dirname, '../../..', fileData.url);
                if (fs.existsSync(absolutePath)) {
                    res.setHeader('Content-Type', contentType);
                    res.setHeader('Accept-Ranges', 'bytes');
                    return res.sendFile(absolutePath);
                } else {
                    if (fs.existsSync(thumbPath)) {
                        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                        res.setHeader('Content-Type', 'image/jpeg');
                        return res.sendFile(thumbPath);
                    }
                    return res.status(404).send("File not found on disk");
                }
            }
        } catch (error) {
            console.error("View file error:", error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                if (!res.headersSent) {
                    return res.status(428).json(getRevokedTelegramResponse());
                }
                return;
            }
            if (!res.headersSent) {
                res.status(500).send(error.message);
            } else if (!res.writableEnded) {
                res.end();
            }
        } finally {
            req.off('close', onClose);
            if (cacheWriteStream) {
                try { cacheWriteStream.destroy(); } catch (_) {}
            }
            if (tempCachePath && fs.existsSync(tempCachePath)) {
                try { fs.unlinkSync(tempCachePath); } catch (_) {}
            }
            await this._closeClient(client);
        }
    };

    _parseHttpRange(rangeHeader, totalSize) {
        if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
        const spec = rangeHeader.replace(/^bytes=/, '').split(',')[0].trim();
        const parts = spec.split('-');
        if (parts.length !== 2) return null;

        let start;
        let end;

        if (parts[0] === '' && parts[1] !== '') {
            // Suffix range: bytes=-500
            const suffixLen = parseInt(parts[1], 10);
            if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
            start = Math.max(0, totalSize - suffixLen);
            end = totalSize - 1;
        } else {
            start = parseInt(parts[0], 10);
            if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null;
            if (parts[1] === '') {
                // Open-ended range (bytes=start-): cap to 4 MB window for fast YouTube-style chunk buffering
                end = Math.min(totalSize - 1, start + STREAM_CHUNK_WINDOW - 1);
            } else {
                end = parseInt(parts[1], 10);
                if (!Number.isFinite(end) || end < start) return null;
                end = Math.min(totalSize - 1, end, start + STREAM_MAX_RANGE_BYTES - 1);
            }
        }

        return { start, end };
    }

    async _streamTelegramRange(client, msg, startByte, endByte, res, isAbortedRef, userid = null, metaInfo = null) {
        if (!msg || !msg.media || endByte < startByte) return false;
        const streamStart = Date.now();
        let firstChunkMs = null;

        let info = null;
        try {
            info = utils.getFileInfo(msg.media);
        } catch (_) {
            return false;
        }
        const location = info?.location;
        const dcId = info?.dcId || client.session.dcId;
        if (!location) return false;

        // Align strictly to 512 KB (MT_PART_SIZE) so every Telegram DC accepts the offset cleanly
        const firstChunkIdx = Math.floor(startByte / MT_PART_SIZE);
        const lastChunkIdx = Math.floor(endByte / MT_PART_SIZE);
        const totalChunks = lastChunkIdx - firstChunkIdx + 1;
        const workerCount = Math.max(1, Math.min(MT_DOWNLOAD_WORKERS, totalChunks));
        const stateRef = { location, dcId, rr: 0 };

        const getSendersFn = (targetDc) => this._getDownloadSenders(userid, client, targetDc);
        await getSendersFn(dcId);

        const results = new Map();
        let nextOffsetIdx = firstChunkIdx;
        let nextWriteIdx = firstChunkIdx;
        let bytesWritten = 0;
        const expectedBytes = endByte - startByte + 1;
        let fatalError = null;
        let notify = null;
        const wake = () => {
            if (notify) {
                const fn = notify;
                notify = null;
                fn();
            }
        };
        const waitForChunk = () => new Promise(resolve => { notify = resolve; });

        const launchWorkers = () => {
            while (!fatalError && !isAbortedRef.aborted && !res.destroyed && nextOffsetIdx <= lastChunkIdx && (nextOffsetIdx - nextWriteIdx) < workerCount) {
                const idx = nextOffsetIdx++;
                const offset = idx * MT_PART_SIZE;
                this._fetchGetFileChunk(client, getSendersFn, stateRef, offset, MT_PART_SIZE)
                    .then((buf) => {
                        results.set(idx, buf);
                        wake();
                    })
                    .catch((err) => {
                        if (!fatalError) fatalError = err;
                        wake();
                    });
            }
        };

        launchWorkers();

        while (nextWriteIdx <= lastChunkIdx) {
            if (isAbortedRef.aborted || res.destroyed) return false;
            if (fatalError) throw fatalError;

            if (!results.has(nextWriteIdx)) {
                await waitForChunk();
                continue;
            }

            const rawBuf = results.get(nextWriteIdx);
            results.delete(nextWriteIdx);
            const currentIdx = nextWriteIdx++;
            launchWorkers();

            if (!rawBuf || rawBuf.length === 0) break;

            const chunkFileStart = currentIdx * MT_PART_SIZE;
            const sliceStart = Math.max(0, startByte - chunkFileStart);
            const remaining = expectedBytes - bytesWritten;
            const sliceEnd = Math.min(rawBuf.length, sliceStart + remaining);
            if (sliceEnd <= sliceStart) continue;

            const outBuf = (sliceStart === 0 && sliceEnd === rawBuf.length)
                ? rawBuf
                : rawBuf.subarray(sliceStart, sliceEnd);

            if (firstChunkMs === null) firstChunkMs = Date.now() - streamStart;
            bytesWritten += outBuf.length;

            if (!res.write(outBuf)) {
                await once(res, 'drain');
            }
            if (bytesWritten >= expectedBytes) break;
        }

        const totalMs = Date.now() - streamStart;
        const mbps = totalMs > 0 ? ((bytesWritten / (1024 * 1024)) / (totalMs / 1000)).toFixed(2) : '0.00';
        console.log(`[Stream 206] ${metaInfo?.name || 'media'} ${startByte}-${endByte} (${bytesWritten} B) | dc=${stateRef.dcId} | ttfb=${firstChunkMs ?? '-'}ms | total=${totalMs}ms | ${mbps} MB/s`);
        return !isAbortedRef.aborted;
    }

    async _getDownloadSenders(userid, client, dcId) {
        const effectiveDc = dcId || client.session.dcId;
        const isHomeDc = effectiveDc === client.session.dcId;
        const poolKey = `${String(userid || 'anon')}:${effectiveDc}`;

        let pool = downloadSenderPools.get(poolKey);
        if (!pool) {
            pool = { senders: [], rr: 0, initPromise: null, lastUsed: Date.now() };
            downloadSenderPools.set(poolKey, pool);
        }
        pool.lastUsed = Date.now();

        // Keep only live connected senders belonging to this client
        pool.senders = pool.senders.filter(s => s && s._ownerClient === client && typeof s.isConnected === 'function' && s.isConnected());

        // Always include the already-connected home sender first (0ms wait)
        if (isHomeDc && client._sender && typeof client._sender.isConnected === 'function' && client._sender.isConnected()) {
            if (!pool.senders.includes(client._sender)) {
                client._sender._ownerClient = client;
                client._sender._isMainRef = true;
                pool.senders.unshift(client._sender);
            }
        }

        if (pool.senders.length >= MT_DOWNLOAD_SENDERS) {
            return pool.senders;
        }

        if (pool.initPromise) {
            await pool.initPromise;
            pool.senders = pool.senders.filter(s => s && s._ownerClient === client && typeof s.isConnected === 'function' && s.isConnected());
            return pool.senders.length > 0 ? pool.senders : [client._sender];
        }

        pool.initPromise = (async () => {
            try {
                // If cross-DC file and pool is empty, borrow primary sender for that DC first
                if (pool.senders.length === 0) {
                    const primary = await client.getSender(effectiveDc);
                    if (primary) {
                        primary._ownerClient = client;
                        primary._isMainRef = true;
                        pool.senders.push(primary);
                    }
                }

                const needed = Math.max(0, MT_DOWNLOAD_SENDERS - pool.senders.length);
                if (needed > 0 && typeof client._createExportedSender === 'function' && typeof client._connectSender === 'function') {
                    const extras = await Promise.allSettled(
                        Array.from({ length: needed }, async () => {
                            const s = client._createExportedSender(effectiveDc);
                            let timedOut = false;
                            const timerRef = { id: null };
                            const connectPromise = client._connectSender(s, effectiveDc).then((connected) => {
                                if (timedOut && connected && !connected._isMainRef) {
                                    connected.disconnect().catch(() => {});
                                }
                                return connected;
                            });
                            const timeoutPromise = new Promise((_, reject) => {
                                timerRef.id = setTimeout(() => {
                                    timedOut = true;
                                    try { s.disconnect(); } catch (_) {}
                                    reject(new Error('Download extra sender connect timeout'));
                                }, DOWNLOAD_SENDER_CONNECT_TIMEOUT_MS);
                            });
                            try {
                                return await Promise.race([connectPromise, timeoutPromise]);
                            } finally {
                                clearTimeout(timerRef.id);
                            }
                        })
                    );
                    for (const res of extras) {
                        if (res.status === 'fulfilled' && res.value && !pool.senders.includes(res.value)) {
                            res.value._ownerClient = client;
                            res.value._isMainRef = false;
                            pool.senders.push(res.value);
                        }
                    }
                }
            } catch (e) {
                console.warn('Download sender pool warning:', e?.message || e);
            }
        })().finally(() => {
            pool.initPromise = null;
        });

        await pool.initPromise;
        return pool.senders.length > 0 ? pool.senders : [client._sender];
    }

    async _fetchGetFileChunk(client, getSendersFn, stateRef, offset, limit) {
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            const senders = await getSendersFn(stateRef.dcId);
            const sender = senders[stateRef.rr++ % senders.length];
            const req = new Api.upload.GetFile({
                location: stateRef.location,
                offset: bigInt(offset),
                limit
            });

            let timerId = null;
            try {
                const invokePromise = client.invokeWithSender(req, sender);
                const timeoutPromise = new Promise((_, reject) => {
                    timerId = setTimeout(() => reject(new Error('CHUNK_TIMEOUT')), DOWNLOAD_CHUNK_TIMEOUT_MS);
                });
                const result = await Promise.race([invokePromise, timeoutPromise]);
                if (result instanceof Api.upload.FileCdnRedirect) {
                    throw new Error('CDN redirect not supported');
                }
                return result.bytes || Buffer.alloc(0);
            } catch (err) {
                lastErr = err;
                if (isTelegramSessionRevokedError(err)) throw err;
                const msgText = String(err?.errorMessage || err?.message || '');
                if (err?.newDc) {
                    stateRef.dcId = err.newDc;
                    continue;
                }
                if (msgText.includes('FLOOD_WAIT') && err?.seconds) {
                    await new Promise(r => setTimeout(r, Math.min(err.seconds, 10) * 1000));
                    continue;
                }
                if (attempt < 3) {
                    await new Promise(r => setTimeout(r, 250 * attempt));
                    continue;
                }
            } finally {
                if (timerId) clearTimeout(timerId);
            }
        }
        throw lastErr || new Error('Failed to fetch file chunk from Telegram');
    }

    async _streamTelegramMessage(client, msg, res, isAbortedRef, cacheWriteStream = null, onBytes = null, userid = null, metaInfo = null) {
        if (!msg || !msg.media) return false;
        const streamStart = Date.now();
        let firstChunkMs = null;
        let streamedBytes = 0;

        let info = null;
        try {
            info = utils.getFileInfo(msg.media);
        } catch (_) {
            info = null;
        }

        const totalSize = info?.size ? Number(info.size.toString()) : Number(metaInfo?.size || 0);
        const location = info?.location;
        const dcId = info?.dcId || client.session.dcId;

        // Fallback to sequential iterDownload only if location or size cannot be determined
        if (!location || !Number.isFinite(totalSize) || totalSize <= 0) {
            const iter = client.iterDownload({
                file: msg.media,
                requestSize: MT_PART_SIZE
            });
            for await (const chunk of iter) {
                if (isAbortedRef.aborted || res.destroyed) return false;
                if (!chunk || chunk.length === 0) continue;
                if (firstChunkMs === null) firstChunkMs = Date.now() - streamStart;
                streamedBytes += chunk.length;
                if (cacheWriteStream) cacheWriteStream.write(chunk);
                if (onBytes) onBytes(chunk.length);
                if (!res.write(chunk)) {
                    await once(res, 'drain');
                }
            }
            const totalMs = Date.now() - streamStart;
            const mbps = totalMs > 0 ? ((streamedBytes / (1024 * 1024)) / (totalMs / 1000)).toFixed(2) : '0.00';
            console.log(`[Download/seq] ${metaInfo?.name || 'file'} (${streamedBytes} B) | dc=${dcId} | meta=${metaInfo?.metaMs ?? '-'}ms | ttfb=${firstChunkMs ?? '-'}ms | total=${totalMs}ms | ${mbps} MB/s`);
            return !isAbortedRef.aborted;
        }

        const totalChunks = Math.ceil(totalSize / MT_PART_SIZE);
        const workerCount = Math.max(1, Math.min(MT_DOWNLOAD_WORKERS, totalChunks));
        const poolKey = `${String(userid || 'anon')}:${dcId}`;
        const stateRef = { location, dcId, rr: 0 };

        // Ensure warm parallel sender pool for this DC
        const senderStart = Date.now();
        const getSendersFn = (targetDc) => this._getDownloadSenders(userid, client, targetDc);
        await getSendersFn(dcId);
        const senderMs = Date.now() - senderStart;

        const results = new Map(); // chunkIndex -> Buffer
        let nextToDispatch = 0;
        let nextToWrite = 0;
        let fatalError = null;
        let notify = null;
        const wake = () => {
            if (notify) {
                const fn = notify;
                notify = null;
                fn();
            }
        };
        const waitForChunk = () => new Promise(resolve => { notify = resolve; });

        const launchWorkers = () => {
            while (!fatalError && !isAbortedRef.aborted && !res.destroyed && nextToDispatch < totalChunks && (nextToDispatch - nextToWrite) < workerCount) {
                const idx = nextToDispatch++;
                const offset = idx * MT_PART_SIZE;
                this._fetchGetFileChunk(client, getSendersFn, stateRef, offset, MT_PART_SIZE)
                    .then((buf) => {
                        results.set(idx, buf);
                        wake();
                    })
                    .catch((err) => {
                        if (!fatalError) fatalError = err;
                        wake();
                    });
            }
        };

        launchWorkers();

        while (nextToWrite < totalChunks) {
            if (isAbortedRef.aborted || res.destroyed) return false;
            if (fatalError) throw fatalError;

            if (!results.has(nextToWrite)) {
                await waitForChunk();
                continue;
            }

            const chunk = results.get(nextToWrite);
            results.delete(nextToWrite);
            nextToWrite++;

            // Keep the sliding window full immediately before awaiting drain
            launchWorkers();

            if (!chunk || chunk.length === 0) continue;
            if (firstChunkMs === null) firstChunkMs = Date.now() - streamStart;
            streamedBytes += chunk.length;
            if (cacheWriteStream) cacheWriteStream.write(chunk);
            if (onBytes) onBytes(chunk.length);
            if (!res.write(chunk)) {
                await once(res, 'drain');
            }
        }

        const pool = downloadSenderPools.get(poolKey);
        const totalMs = Date.now() - streamStart;
        const mbps = totalMs > 0 ? ((streamedBytes / (1024 * 1024)) / (totalMs / 1000)).toFixed(2) : '0.00';
        console.log(`[Download] ${metaInfo?.name || 'file'} (${streamedBytes} B) | dc=${stateRef.dcId} | senders=${pool?.senders?.length || 1} | meta=${metaInfo?.metaMs ?? '-'}ms | sender=${senderMs}ms | ttfb=${firstChunkMs ?? '-'}ms | total=${totalMs}ms | ${mbps} MB/s`);

        return !isAbortedRef.aborted;
    }

    downloadFile = async (req, res, next) => {
        let client = null;
        let tempCachePath = null;
        let cacheWriteStream = null;
        const isAbortedRef = { aborted: false };
        const onClose = () => {
            if (!res.writableEnded) {
                isAbortedRef.aborted = true;
            }
        };
        req.on('close', onClose);

        try {
            const { fileId } = req.body;
            const ObjectId = Methods.getObjectId();

            const pipeline = [{ $match: { _id: new ObjectId(fileId) } }];
            const fileRec = await MainDB.getmenual('tblcloud_files', new _File(), pipeline);

            if (!fileRec.ResultData || fileRec.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: "File not found" };
                return next();
            }

            const fileData = fileRec.ResultData[0];

            // Protect hidden vault files — require valid vaultToken matching owner
            if (fileData.isHidden === 1) {
                const vToken = req.headers['x-vault-token'] || req.body?.vaultToken;
                if (!verifyVaultToken(vToken, fileData.userId?.toString())) {
                    return res.status(403).json({ status: 403, message: "Hidden folder is locked." });
                }
            }

            // Verify download permission if shared
            const reqUserId = req.headers['uid'];
            if (reqUserId && fileData.userId?.toString() !== reqUserId.toString()) {
                const directShare = await MainDB.getmenual('tblcloud_shares', new _Share(), [{
                    $match: {
                        itemId: fileData._id,
                        itemType: 'file',
                        sharedWithUserId: new ObjectId(reqUserId)
                    }
                }]);
                if (directShare.ResultData && directShare.ResultData.length > 0) {
                    if (directShare.ResultData[0].canDownload === false) {
                        return res.status(403).json({ status: 403, message: "Download permission has been disabled for this file." });
                    }
                } else if (fileData.parentFolderId) {
                    const folderPerms = await ShareController._getFolderSharePermissions(fileData.parentFolderId, reqUserId);
                    if (folderPerms && folderPerms.canDownload === false) {
                        return res.status(403).json({ status: 403, message: "Download permission has been disabled for this file." });
                    }
                }
            }

            const cachePath = path.join(cacheDir, `${fileId}`);
            const fileName = fileData.name || `${fileId}`;
            const ext = path.extname(fileName).toLowerCase();
            let contentType = fileData.mimetype;
            if (!contentType || contentType === 'application/octet-stream') {
                if (ext === '.pdf') contentType = 'application/pdf';
                else if (['.jpg', '.jpeg'].includes(ext)) contentType = 'image/jpeg';
                else if (ext === '.png') contentType = 'image/png';
                else if (ext === '.webp') contentType = 'image/webp';
                else if (ext === '.gif') contentType = 'image/gif';
                else if (ext === '.mp4') contentType = 'video/mp4';
                else if (ext === '.webm') contentType = 'video/webm';
                else if (ext === '.mkv') contentType = 'video/x-matroska';
                else if (ext === '.mp3') contentType = 'audio/mpeg';
                else contentType = 'application/octet-stream';
            }

            // 1. Sub-10ms disk cache hit for small verified full-resolution files
            if (fs.existsSync(cachePath)) {
                if (isValidCachedFile(cachePath, fileData.size)) {
                    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(fileName) + '"');
                    res.setHeader('Content-Type', contentType);
                    if (fileData.size) res.setHeader('Content-Length', fileData.size);
                    return res.sendFile(cachePath);
                } else {
                    try { fs.unlinkSync(cachePath); } catch (_) {}
                }
            }

            if (fileData.telegramMessageId) {
                const userid = req.headers['uid'] || fileData.userId?.toString();
                const metaStart = Date.now();
                client = await this._getTelegramClient(userid);

                if (fileData.isSplit && Array.isArray(fileData.parts) && fileData.parts.length > 0) {
                    const sortedParts = [...fileData.parts].sort((a, b) => a.partIndex - b.partIndex);
                    const msgIds = sortedParts.map(p => p.telegramMessageId).filter(Boolean);
                    // Single batched Telegram API call for all split part metadata
                    const messages = await client.getMessages("me", { ids: msgIds });
                    const metaMs = Date.now() - metaStart;
                    const msgMap = new Map();
                    for (const m of (messages || [])) {
                        if (m && m.id) msgMap.set(m.id, m);
                    }

                    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(fileName) + '"');
                    res.setHeader('Content-Type', contentType);
                    res.setHeader('X-Accel-Buffering', 'no');
                    if (fileData.size) res.setHeader('Content-Length', fileData.size);
                    if (typeof res.flushHeaders === 'function') res.flushHeaders();

                    for (const part of sortedParts) {
                        if (isAbortedRef.aborted) break;
                        const msg = msgMap.get(part.telegramMessageId);
                        if (!msg) continue;
                        const ok = await this._streamTelegramMessage(client, msg, res, isAbortedRef, null, null, userid, { name: `${fileName} (part ${part.partIndex})`, size: part.size, metaMs });
                        if (!ok) break;
                    }
                    if (!res.writableEnded) res.end();
                    return;
                }

                const messages = await client.getMessages("me", { ids: [fileData.telegramMessageId] });
                const metaMs = Date.now() - metaStart;
                const msg = messages?.[0];
                if (!msg) {
                    req.ResponseBody = { status: 404, message: "File not found on Telegram." };
                    return next();
                }

                // Stream 512 KB chunks straight to client (instant TTFB, ~2 MB max RAM even for 2+ GB files)
                const shouldCache = Number(fileData.size) > 0 && Number(fileData.size) <= MAX_LOCAL_CACHE_SIZE && fileData.isHidden !== 1;
                let writtenBytes = 0;
                if (shouldCache) {
                    tempCachePath = `${cachePath}.tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                    try {
                        cacheWriteStream = fs.createWriteStream(tempCachePath);
                        cacheWriteStream.on('error', () => {
                            cacheWriteStream = null;
                        });
                    } catch (_) {
                        cacheWriteStream = null;
                        tempCachePath = null;
                    }
                }

                res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(fileName) + '"');
                res.setHeader('Content-Type', contentType);
                res.setHeader('X-Accel-Buffering', 'no');
                if (fileData.size) res.setHeader('Content-Length', fileData.size);
                if (typeof res.flushHeaders === 'function') res.flushHeaders();

                const completed = await this._streamTelegramMessage(
                    client,
                    msg,
                    res,
                    isAbortedRef,
                    cacheWriteStream,
                    (n) => { writtenBytes += n; },
                    userid,
                    { name: fileName, size: fileData.size, metaMs }
                );

                // Commit temp cache atomically only if full file finished cleanly with exact size
                if (cacheWriteStream) {
                    const streamToClose = cacheWriteStream;
                    const tmpPath = tempCachePath;
                    cacheWriteStream = null;
                    tempCachePath = null;
                    await new Promise(resolve => streamToClose.end(resolve));
                    if (completed && writtenBytes === Number(fileData.size)) {
                        try { fs.renameSync(tmpPath, cachePath); } catch (_) {
                            try { fs.unlinkSync(tmpPath); } catch (__) {}
                        }
                    } else {
                        try { fs.unlinkSync(tmpPath); } catch (_) {}
                    }
                }

                if (!res.writableEnded) res.end();
                return;
            } else {
                // Fallback for legacy files
                const absolutePath = path.join(__dirname, '../../..', fileData.url);
                return res.download(absolutePath, fileData.name);
            }
        } catch (error) {
            console.error("Download error:", error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                if (!res.headersSent) {
                    req.ResponseBody = getRevokedTelegramResponse();
                    return next();
                }
            }
            if (!res.headersSent) {
                req.ResponseBody = { status: 500, message: error.message };
                return next();
            }
            if (!res.writableEnded) res.end();
        } finally {
            req.off('close', onClose);
            if (cacheWriteStream) {
                try { cacheWriteStream.destroy(); } catch (_) {}
            }
            if (tempCachePath && fs.existsSync(tempCachePath)) {
                try { fs.unlinkSync(tempCachePath); } catch (_) {}
            }
            await this._closeClient(client);
        }
    };

    toggleStar = async (req, res, next) => {
        try {
            const { itemId, type, isStarred } = req.body;
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();

            const collectionName = type === 'file' ? 'tblcloud_files' : 'tblcloud_folders';
            const schemaObj = type === 'file' ? new _File() : new _Folder();

            const result = await MainDB.Update(
                collectionName,
                schemaObj,
                [
                    { _id: new ObjectId(itemId), userId: new ObjectId(userid) },
                    { $set: { isStarred: isStarred ? 1 : 0 } }
                ]
            );

            req.ResponseBody = { status: 200, message: `Item ${isStarred ? 'starred' : 'unstarred'} successfully`, data: result.data };
            next();
        } catch (error) {
            console.error(error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    moveFile = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid || req.userauth?.data?.uid;
            const { fileId, targetParentFolderId } = req.body;

            const isValidTarget = targetParentFolderId && targetParentFolderId !== 'ROOT' && targetParentFolderId !== 'null' && targetParentFolderId !== 'undefined';
            const targetObjectId = isValidTarget ? new ObjectId(targetParentFolderId) : null;

            const updateResp = await MainDB.Update(
                "tblcloud_files",
                new _File(),
                [
                    { _id: new ObjectId(fileId), userId: new ObjectId(userid) },
                    { $set: { parentFolderId: targetObjectId } }
                ]
            );

            req.ResponseBody = { status: 200, message: "File moved successfully", data: updateResp.data };
            next();
        } catch (error) {
            console.error("Move file error:", error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    getStarred = async (req, res, next) => {
        try {
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();

            const folderPipeline = [
                { $match: { userId: new ObjectId(userid), isDeleted: 0, isStarred: 1 } },
                { $sort: { createdAt: -1 } }
            ];
            const folders = await MainDB.getmenual("tblcloud_folders", new _Folder(), folderPipeline);

            const filePipeline = [
                { $match: { userId: new ObjectId(userid), isDeleted: 0, isStarred: 1, isHidden: { $ne: 1 } } },
                { $sort: { createdAt: -1 } }
            ];
            const files = await MainDB.getmenual("tblcloud_files", new _File(), filePipeline);

            req.ResponseBody = {
                status: 200,
                message: "Fetched starred items",
                data: {
                    folders: folders.ResultData || [],
                    files: files.ResultData || []
                }
            };
            next();
        } catch (error) {
            console.error(error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    deleteFile = async (req, res, next) => {
        try {
            const { fileId } = req.body;
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();

            const result = await MainDB.Update(
                "tblcloud_files",
                new _File(),
                [
                    { _id: new ObjectId(fileId), userId: new ObjectId(userid) },
                    { $set: { isDeleted: 1, deletedAt: new Date() } }
                ]
            );

            req.ResponseBody = { status: 200, message: "File moved to bin", data: result.data };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    recoverFile = async (req, res, next) => {
        try {
            const { fileId } = req.body;
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();

            const result = await MainDB.Update(
                "tblcloud_files",
                new _File(),
                [
                    { _id: new ObjectId(fileId), userId: new ObjectId(userid) },
                    { $set: { isDeleted: 0, deletedAt: null } }
                ]
            );

            req.ResponseBody = { status: 200, message: "File recovered", data: result.data };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    permanentDeleteFile = async (req, res, next) => {
        try {
            const { fileId } = req.body;
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();

            const fileRec = await MainDB.getmenual('tblcloud_files', new _File(), [{ $match: { _id: new ObjectId(fileId) } }]);
            if (fileRec.ResultData && fileRec.ResultData.length > 0) {
                const fileItem = fileRec.ResultData[0];
                if (fileItem.telegramMessageId) {
                    try {
                        const client = await this._getTelegramClient(userid);
                        try {
                            const msgIds = [];
                            if (fileItem.isSplit && Array.isArray(fileItem.parts) && fileItem.parts.length > 0) {
                                for (const p of fileItem.parts) {
                                    if (p.telegramMessageId) msgIds.push(p.telegramMessageId);
                                }
                            }
                            if (fileItem.telegramMessageId && !msgIds.includes(fileItem.telegramMessageId)) {
                                msgIds.push(fileItem.telegramMessageId);
                            }
                            if (msgIds.length > 0) {
                                await client.deleteMessages("me", msgIds, { revoke: true });
                            }
                        } finally {
                            await this._closeClient(client);
                        }
                    } catch (e) {
                        console.error("Failed to delete from Telegram:", e);
                    }
                }
                const thumbPath = path.join(thumbDir, `${fileId}.jpg`);
                if (fs.existsSync(thumbPath)) {
                    try { fs.unlinkSync(thumbPath); } catch (_) {}
                }
                const filePath = path.join(__dirname, '../../..', fileItem.url);
                if (fs.existsSync(filePath)) {
                    try {
                        fs.unlinkSync(filePath);
                    } catch (e) {}
                }
            }

            const result = await MainDB.Delete(
                "tblcloud_files",
                new _File(),
                { _id: new ObjectId(fileId), userId: new ObjectId(userid) }
            );

            req.ResponseBody = { status: 200, message: "File permanently deleted", data: result };
            next();
        } catch (error) {
            console.error(error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    initChunkedUpload = async (req, res, next) => {
        try {
            const userid = req.headers['uid'];
            const { uploadId, name, mimetype = 'application/octet-stream', size, parentFolderId } = req.body || {};
            const fileSize = Number(size);
            const ObjectId = Methods.getObjectId();

            if (!uploadId || !name) {
                req.ResponseBody = { status: 400, message: "uploadId and file name are required." };
                return next();
            }
            if (!Number.isFinite(fileSize) || fileSize <= 0) {
                req.ResponseBody = { status: 400, message: `File '${name}' is empty (0 bytes). Empty files cannot be uploaded to Telegram.` };
                return next();
            }

            const normalizedParentId = (!parentFolderId || parentFolderId === 'null') ? null : parentFolderId;

            // Check upload permission if uploading into a shared folder
            let effectiveOwnerId = userid;
            if (normalizedParentId) {
                const parentFolderResp = await MainDB.getmenual('tblcloud_folders', new _Folder(), [{
                    $match: { _id: new ObjectId(normalizedParentId), isDeleted: 0 }
                }]);
                if (parentFolderResp.ResultData && parentFolderResp.ResultData.length > 0) {
                    const parentFolder = parentFolderResp.ResultData[0];
                    if (parentFolder.userId?.toString() !== userid.toString()) {
                        const folderPerms = await ShareController._getFolderSharePermissions(normalizedParentId, userid);
                        if (!folderPerms || folderPerms.canUpload !== true) {
                            req.ResponseBody = { status: 403, message: "Upload permission has not been granted for this shared folder." };
                            return next();
                        }
                        effectiveOwnerId = parentFolder.userId;
                    }
                }
            }

            const client = await this._getTelegramClient(userid);
            const isSplit = fileSize > TELEGRAM_SAFE_CHUNK_SIZE;
            const totalParts = isSplit ? Math.ceil(fileSize / TELEGRAM_SAFE_CHUNK_SIZE) : 1;

            const parts = new Map();
            for (let partIndex = 1; partIndex <= totalParts; partIndex++) {
                const start = (partIndex - 1) * TELEGRAM_SAFE_CHUNK_SIZE;
                const end = Math.min(fileSize, partIndex * TELEGRAM_SAFE_CHUNK_SIZE);
                const partSize = end - start;
                const partCaption = isSplit ? `${name}.part${partIndex}` : name;
                parts.set(partIndex, {
                    partIndex,
                    partSize,
                    partCaption,
                    isLarge: partSize > LARGE_FILE_THRESHOLD,
                    fileId: readBigIntFromBuffer(generateRandomBytes(8), true, true),
                    mtPartCount: Math.ceil(partSize / MT_PART_SIZE),
                    uploadedParts: new Set(),
                    committed: false,
                    committing: false,
                    commitPromise: null,
                    telegramMessageId: null
                });
            }

            const session = {
                uploadId,
                userid: String(userid),
                effectiveOwnerId: String(effectiveOwnerId),
                parentFolderId: normalizedParentId,
                name,
                mimetype,
                size: fileSize,
                isSplit,
                totalParts,
                parts,
                uploadedBytes: 0,
                canceled: false,
                client,
                senders: [],
                senderRr: 0,
                senderPoolPromise: null,
                lastActivity: Date.now()
            };

            chunkedUploads.set(uploadId, session);
            uploadProgressMap.set(uploadId, { progress: 0, stage: 'telegram', status: 'uploading' });

            // Persist tiny session metadata in MongoDB so server restarts/crashes can resume seamlessly
            try {
                const dbSession = await MainDB.executedata('i', new _UploadSession(), 'tblcloud_uploadsessions', serializeSessionForDb(session), false);
                if (dbSession?.status === 200 && dbSession?.data?._id) {
                    session._dbId = dbSession.data._id;
                }
            } catch (dbErr) {
                console.error("Failed to create persisted upload session:", dbErr?.message || dbErr);
            }

            req.ResponseBody = {
                status: 200,
                message: "Chunked upload initialized",
                data: {
                    uploadId,
                    httpChunkSize: HTTP_CHUNK_SIZE,
                    tgPartSize: TELEGRAM_SAFE_CHUNK_SIZE,
                    mtPartSize: MT_PART_SIZE,
                    totalParts,
                    isSplit
                }
            };
            next();
        } catch (error) {
            console.error("Init chunked upload error:", error?.message || error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                req.ResponseBody = getRevokedTelegramResponse();
                return next();
            }
            const errStr = error?.message || "";
            const isTgMissing = errStr.includes("Telegram account not linked") || errStr.includes("session expired");
            req.ResponseBody = {
                status: isTgMissing ? 400 : 500,
                message: error.message || "Failed to initialize upload",
                telegramConnected: !isTgMissing
            };
            next();
        }
    };

    async _ensureUploadSenders(session, client) {
        if (session.senders.length >= MT_SENDER_POOL_SIZE) return session.senders;
        if (session.senderPoolPromise) return session.senderPoolPromise;

        session.senderPoolPromise = (async () => {
            const dcId = client.session.dcId;
            const primary = await client.getSender(dcId);
            if (primary && !session.senders.includes(primary)) {
                session.senders.push(primary);
            }

            // Open parallel TCP senders to the same DC with a 10s timeout so GramJS's
            // internal reconnect loop can never hang the chunk request indefinitely.
            const needed = Math.max(0, MT_SENDER_POOL_SIZE - session.senders.length);
            if (needed > 0 && typeof client._createExportedSender === 'function' && typeof client._connectSender === 'function') {
                const extras = await Promise.allSettled(
                    Array.from({ length: needed }, async () => {
                        const s = client._createExportedSender(dcId);
                        let timedOut = false;
                        const timerRef = { id: null };
                        const connectPromise = client._connectSender(s, dcId).then((connected) => {
                            if (timedOut && connected && connected !== primary) {
                                connected.disconnect().catch(() => {});
                            }
                            return connected;
                        });
                        const timeoutPromise = new Promise((_, reject) => {
                            timerRef.id = setTimeout(() => {
                                timedOut = true;
                                try { s.disconnect(); } catch (_) {}
                                reject(new Error('Extra sender connect timeout'));
                            }, 10000);
                        });
                        try {
                            return await Promise.race([connectPromise, timeoutPromise]);
                        } finally {
                            clearTimeout(timerRef.id);
                        }
                    })
                );
                for (const result of extras) {
                    if (result.status === 'fulfilled' && result.value) {
                        session.senders.push(result.value);
                    }
                }
            }
            return session.senders;
        })().finally(() => {
            session.senderPoolPromise = null;
        });

        return session.senderPoolPromise;
    }

    async _getOrRestoreSession(uploadId, userid) {
        let session = chunkedUploads.get(uploadId);
        if (session) return session;

        // Deduplicate concurrent MongoDB restores after a server restart
        if (!restoreSessionPromises.has(uploadId)) {
            const promise = (async () => {
                try {
                    const dbRec = await MainDB.getmenual('tblcloud_uploadsessions', new _UploadSession(), [{
                        $match: { uploadId: String(uploadId) }
                    }]);
                    const doc = dbRec?.ResultData?.[0];
                    if (!doc) return null;
                    if (String(doc.userid) !== String(userid)) {
                        return { unauthorized: true };
                    }
                    const client = await this._getTelegramClient(userid);
                    const restored = hydrateSessionFromDb(doc, client);
                    chunkedUploads.set(uploadId, restored);
                    return restored;
                } catch (err) {
                    console.error("Failed to restore upload session:", err?.message || err);
                    return null;
                } finally {
                    restoreSessionPromises.delete(uploadId);
                }
            })();
            restoreSessionPromises.set(uploadId, promise);
        }

        return restoreSessionPromises.get(uploadId);
    }

    uploadChunk = async (req, res, next) => {
        const uploadId = req.headers['x-upload-id'];
        const partIndex = Number(req.headers['x-part-index']);
        const chunkOffset = Number(req.headers['x-chunk-offset']);
        try {
            const userid = String(req.headers['uid']);
            const session = await this._getOrRestoreSession(uploadId, userid);

            if (!session) {
                req.ResponseBody = { status: 404, message: "Upload session not found or expired." };
                return next();
            }
            if (session.unauthorized || session.userid !== userid) {
                req.ResponseBody = { status: 403, message: "Unauthorized upload session." };
                return next();
            }
            if (session.canceled) {
                req.ResponseBody = { status: 499, message: "USER_CANCELED" };
                return next();
            }

            const partState = session.parts.get(partIndex);
            if (!partState) {
                req.ResponseBody = { status: 400, message: `Invalid part index: ${partIndex}` };
                return next();
            }

            const chunkBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            if (chunkBuffer.length === 0) {
                req.ResponseBody = { status: 400, message: "Empty chunk payload." };
                return next();
            }
            if (!Number.isFinite(chunkOffset) || chunkOffset < 0 || chunkOffset % MT_PART_SIZE !== 0) {
                req.ResponseBody = { status: 400, message: "Chunk offset must be a multiple of 512 KB." };
                return next();
            }

            session.lastActivity = Date.now();
            const client = await this._getTelegramClient(userid);
            session.client = client;

            // Reuse parallel MTProto TCP sender pool (up to MT_SENDER_POOL_SIZE connections)
            const senders = await this._ensureUploadSenders(session, client);
            const pickSender = async () => {
                if (senders.length > 0) {
                    const candidate = senders[session.senderRr++ % senders.length];
                    if (candidate && candidate.isConnected()) return candidate;
                }
                return await client.getSender(client.session.dcId);
            };

            // Slice the HTTP chunk into 512 KB MTProto parts (skip already-uploaded slices on retry)
            const slices = [];
            for (let localOff = 0; localOff < chunkBuffer.length; localOff += MT_PART_SIZE) {
                const sliceEnd = Math.min(localOff + MT_PART_SIZE, chunkBuffer.length);
                const filePart = (chunkOffset + localOff) / MT_PART_SIZE;
                if (partState.uploadedParts.has(filePart)) continue;
                slices.push({
                    filePart,
                    bytes: chunkBuffer.subarray(localOff, sliceEnd)
                });
            }

            const fileLabel = session.isSplit ? `${session.name} (Part ${partIndex}/${session.totalParts})` : session.name;

            const uploadSlice = async ({ filePart, bytes }) => {
                while (true) {
                    if (session.canceled || uploadProgressMap.get(uploadId)?.canceled) {
                        session.canceled = true;
                        throw new Error("USER_CANCELED");
                    }
                    let sender;
                    try {
                        sender = await pickSender();
                        await sender.send(partState.isLarge
                            ? new Api.upload.SaveBigFilePart({
                                fileId: partState.fileId,
                                filePart,
                                fileTotalParts: partState.mtPartCount,
                                bytes
                            })
                            : new Api.upload.SaveFilePart({
                                fileId: partState.fileId,
                                filePart,
                                bytes
                            })
                        );
                    } catch (err) {
                        if (err?.seconds) {
                            await new Promise(r => setTimeout(r, err.seconds * 1000));
                            continue;
                        }
                        if (sender && !sender.isConnected()) {
                            await new Promise(r => setTimeout(r, 500));
                            continue;
                        }
                        throw err;
                    }

                    // Track unique parts so retries never double-count progress
                    if (!partState.uploadedParts.has(filePart)) {
                        partState.uploadedParts.add(filePart);
                        session.uploadedBytes += bytes.length;
                    }

                    const progress = Math.min(99, Math.round((session.uploadedBytes / session.size) * 100));
                    uploadProgressMap.set(uploadId, {
                        progress,
                        stage: 'telegram',
                        fileName: fileLabel
                    });
                    emitSocketUpdate({
                        uploadId,
                        progress,
                        stage: 'telegram',
                        fileName: fileLabel,
                        status: 'uploading'
                    });
                    break;
                }
            };

            // Sliding-window concurrency pool: no batch barrier stalls
            let nextIdx = 0;
            let sliceError = null;
            const workerCount = Math.min(MT_UPLOAD_CONCURRENCY, slices.length);
            const runWorker = async () => {
                while (!sliceError) {
                    const idx = nextIdx++;
                    if (idx >= slices.length) break;
                    try {
                        await uploadSlice(slices[idx]);
                    } catch (err) {
                        sliceError = err;
                        break;
                    }
                }
            };
            await Promise.all(Array.from({ length: workerCount }, runWorker));
            if (sliceError) throw sliceError;

            // If all 512 KB slices for this Telegram part are done, commit it to Saved Messages
            if (partState.uploadedParts.size === partState.mtPartCount && !partState.committed && !partState.committing) {
                partState.committing = true;
                const commitPromise = (async () => {
                    if (session.canceled) throw new Error("USER_CANCELED");
                    const inputFile = partState.isLarge
                        ? new Api.InputFileBig({
                            id: partState.fileId,
                            parts: partState.mtPartCount,
                            name: partState.partCaption
                        })
                        : new Api.InputFile({
                            id: partState.fileId,
                            parts: partState.mtPartCount,
                            name: partState.partCaption,
                            md5Checksum: ""
                        });

                    const tgRes = await client.sendFile("me", {
                        file: inputFile,
                        caption: session.isSplit ? `${session.name} (Part ${partIndex}/${session.totalParts})` : session.name,
                        forceDocument: true
                    });

                    partState.telegramMessageId = tgRes.id;
                    partState.committed = true;
                    await persistUploadSession(session);
                })();
                partState.commitPromise = commitPromise;
                commitPromise.catch(() => {
                    partState.committing = false;
                    if (partState.commitPromise === commitPromise) {
                        partState.commitPromise = null;
                    }
                });
            }

            if (partState.commitPromise) {
                await partState.commitPromise;
            } else {
                // Debounced non-blocking persist so MongoDB latency never slows down chunk responses
                schedulePersistUploadSession(session);
            }

            req.ResponseBody = {
                status: 200,
                message: "Chunk uploaded",
                data: {
                    partIndex,
                    uploadedBytes: session.uploadedBytes,
                    progress: Math.min(99, Math.round((session.uploadedBytes / session.size) * 100)),
                    partCommitted: partState.committed
                }
            };
            next();
        } catch (error) {
            if (error?.message === "USER_CANCELED") {
                req.ResponseBody = { status: 499, message: "USER_CANCELED" };
                return next();
            }
            if (isTelegramSessionRevokedError(error)) {
                const userid = req.headers['uid'];
                await this._invalidateTelegramSession(userid);
                const session = chunkedUploads.get(uploadId);
                if (session) {
                    session.canceled = true;
                    chunkedUploads.delete(uploadId);
                    await cleanupSessionSenders(session);
                }
                await deletePersistedUploadSession(uploadId);
                const revokedResp = getRevokedTelegramResponse();
                emitSocketUpdate({
                    uploadId,
                    status: 'failed',
                    error: revokedResp.message,
                    code: revokedResp.code
                });
                req.ResponseBody = revokedResp;
                return next();
            }
            console.error("Upload chunk error:", error?.message || error);
            req.ResponseBody = {
                status: 500,
                message: error.message || "Failed to upload chunk"
            };
            next();
        }
    };

    completeChunkedUpload = async (req, res, next) => {
        try {
            const userid = String(req.headers['uid']);
            const { uploadId } = req.body || {};
            const session = await this._getOrRestoreSession(uploadId, userid);
            const ObjectId = Methods.getObjectId();

            if (!session) {
                req.ResponseBody = { status: 404, message: "Upload session not found or expired." };
                return next();
            }
            if (session.unauthorized || session.userid !== userid) {
                req.ResponseBody = { status: 403, message: "Unauthorized upload session." };
                return next();
            }
            if (session.canceled) {
                req.ResponseBody = { status: 499, message: "USER_CANCELED" };
                return next();
            }

            // Await any in-flight part commits and verify all parts are committed
            const sortedParts = Array.from(session.parts.values()).sort((a, b) => a.partIndex - b.partIndex);
            const uploadedParts = [];
            for (const part of sortedParts) {
                if (part.commitPromise) {
                    await part.commitPromise;
                }
                if (!part.committed || !part.telegramMessageId) {
                    req.ResponseBody = {
                        status: 400,
                        message: `Part ${part.partIndex}/${session.totalParts} is incomplete (${part.uploadedParts.size}/${part.mtPartCount} slices uploaded).`
                    };
                    return next();
                }
                uploadedParts.push({
                    partIndex: part.partIndex,
                    totalParts: session.totalParts,
                    telegramMessageId: part.telegramMessageId,
                    size: part.partSize
                });
            }

            const fileData = {
                name: session.name,
                originalName: session.name,
                mimetype: session.mimetype,
                size: session.size,
                url: `/telegram/${uploadedParts[0].telegramMessageId}`,
                telegramMessageId: uploadedParts[0].telegramMessageId,
                isSplit: session.isSplit,
                totalParts: session.totalParts,
                parts: uploadedParts,
                parentFolderId: session.parentFolderId ? new ObjectId(session.parentFolderId) : null,
                userId: new ObjectId(session.effectiveOwnerId),
                uploadedByUserId: new ObjectId(session.userid),
                isDeleted: 0,
                isStarred: 0
            };

            const dbRes = await MainDB.executedata('i', new _File(), 'tblcloud_files', fileData, false);
            chunkedUploads.delete(uploadId);
            await cleanupSessionSenders(session);
            await deletePersistedUploadSession(uploadId);

            if (dbRes.status !== 200) {
                // Clean up committed Telegram messages if DB insert failed
                try {
                    const msgIds = uploadedParts.map(p => p.telegramMessageId);
                    await session.client.deleteMessages("me", msgIds, { revoke: true });
                } catch (_) {}
                req.ResponseBody = { status: 500, message: dbRes.message || "Failed to save file metadata." };
                return next();
            }

            uploadProgressMap.set(uploadId, { progress: 100, stage: 'completed' });
            emitSocketUpdate({
                uploadId,
                progress: 100,
                stage: 'completed',
                status: 'completed'
            });
            setTimeout(() => uploadProgressMap.delete(uploadId), 30000);

            req.ResponseBody = {
                status: 200,
                message: "File uploaded successfully to your Telegram Saved Messages",
                data: [dbRes.data]
            };
            next();
        } catch (error) {
            console.error("Complete chunked upload error:", error?.message || error);
            if (isTelegramSessionRevokedError(error)) {
                await this._invalidateTelegramSession(req.headers['uid']);
                const revokedResp = getRevokedTelegramResponse();
                const uploadId = req.body?.uploadId;
                if (uploadId) {
                    emitSocketUpdate({ uploadId, status: 'failed', error: revokedResp.message, code: revokedResp.code });
                }
                req.ResponseBody = revokedResp;
                return next();
            }
            const uploadId = req.body?.uploadId;
            if (uploadId) {
                emitSocketUpdate({
                    uploadId,
                    status: 'failed',
                    error: error.message
                });
            }
            req.ResponseBody = { status: 500, message: error.message || "Failed to finalize upload" };
            next();
        }
    };

    getUploadProgress = async (req, res, next) => {
        try {
            const uploadId = req.params.uploadId || req.query.uploadId;
            const data = uploadProgressMap.get(uploadId) || { progress: 0, stage: 'waiting' };
            req.ResponseBody = { status: 200, message: "Progress fetched", data };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    cancelUpload = async (req, res, next) => {
        try {
            const uploadId = req.params.uploadId || req.body?.uploadId;
            if (uploadId) {
                if (uploadProgressMap.has(uploadId)) {
                    uploadProgressMap.set(uploadId, { ...uploadProgressMap.get(uploadId), canceled: true });
                }
                const session = chunkedUploads.get(uploadId);
                if (session) {
                    session.canceled = true;
                    chunkedUploads.delete(uploadId);
                    await cleanupSessionSenders(session);
                    const msgIds = Array.from(session.parts.values())
                        .map(p => p.telegramMessageId)
                        .filter(Boolean);
                    if (msgIds.length > 0 && session.client && !session.client._destroyed) {
                        try {
                            await session.client.deleteMessages("me", msgIds, { revoke: true });
                        } catch (_) {}
                    }
                }
                await deletePersistedUploadSession(uploadId);
                emitSocketUpdate({
                    uploadId,
                    status: 'cancelled',
                    stage: 'cancelled',
                    stageText: 'Cancelled'
                });
            }
            req.ResponseBody = { status: 200, message: "Upload canceled" };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    recordRecentFile = async (req, res, next) => {
        try {
            const userid = req.headers['uid'];
            const { fileId } = req.body || {};
            if (!userid || !fileId) {
                req.ResponseBody = { status: 400, message: "fileId is required." };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            let fileObjId;
            try {
                fileObjId = new ObjectId(fileId);
            } catch {
                req.ResponseBody = { status: 400, message: "Invalid fileId." };
                return next();
            }

            const fileResp = await MainDB.getmenual('tblcloud_files', new _File(), [
                { $match: { _id: fileObjId, isDeleted: 0, isHidden: { $ne: 1 } } }
            ]);
            const fileDoc = fileResp?.ResultData?.[0];
            if (!fileDoc) {
                // Ignore missing/deleted/hidden files without erroring the preview
                req.ResponseBody = { status: 200, message: "Skipped", data: null };
                return next();
            }

            const userObjId = new ObjectId(userid);
            // Verify owner or shared access
            let hasAccess = String(fileDoc.userId) === String(userid);
            if (!hasAccess) {
                const directShare = await MainDB.getmenual('tblcloud_shares', new _Share(), [{
                    $match: { itemId: fileDoc._id, itemType: 'file', sharedWithUserId: userObjId, canView: { $ne: false } }
                }]);
                if (directShare?.ResultData?.length > 0) {
                    hasAccess = true;
                } else if (fileDoc.parentFolderId) {
                    const folderPerms = await ShareController._getFolderSharePermissions(fileDoc.parentFolderId, userid);
                    if (folderPerms && folderPerms.canView !== false) {
                        hasAccess = true;
                    }
                }
            }

            if (!hasAccess) {
                req.ResponseBody = { status: 403, message: "No access to this file." };
                return next();
            }

            const now = new Date();
            const modelInfo = MainDB.createmodel('tblcloud_recent_files', new _RecentFile());
            await modelInfo.objModel.findOneAndUpdate(
                { userId: userObjId, fileId: fileObjId },
                { $set: { openedAt: now } },
                { upsert: true, new: true }
            );

            req.ResponseBody = {
                status: 200,
                message: "Recent file recorded",
                data: { fileId: String(fileId), openedAt: now.toISOString() }
            };
            next();
        } catch (error) {
            console.error("recordRecentFile error:", error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };

    getRecentFiles = async (req, res, next) => {
        try {
            const userid = req.headers['uid'];
            const ObjectId = Methods.getObjectId();
            const userObjId = new ObjectId(userid);

            const modelInfo = MainDB.createmodel('tblcloud_recent_files', new _RecentFile());
            const recentEntries = await modelInfo.objModel
                .find({ userId: userObjId })
                .sort({ openedAt: -1 })
                .limit(50)
                .lean();

            if (!recentEntries.length) {
                req.ResponseBody = { status: 200, message: "Fetched recent files", data: [] };
                return next();
            }

            const fileIds = recentEntries.map(r => r.fileId);
            const filesResp = await MainDB.getmenual('tblcloud_files', new _File(), [
                { $match: { _id: { $in: fileIds }, isDeleted: 0, isHidden: { $ne: 1 } } }
            ]);
            const fileMap = new Map();
            for (const f of (filesResp?.ResultData || [])) {
                fileMap.set(String(f._id), f);
            }

            const orderedFiles = [];
            for (const entry of recentEntries) {
                const file = fileMap.get(String(entry.fileId));
                if (!file) continue;
                orderedFiles.push({
                    ...file,
                    openedAt: entry.openedAt,
                    isShared: String(file.userId) !== String(userid)
                });
            }

            req.ResponseBody = {
                status: 200,
                message: "Fetched recent files",
                data: orderedFiles
            };
            next();
        } catch (error) {
            console.error("getRecentFiles error:", error);
            req.ResponseBody = { status: 500, message: error.message };
            next();
        }
    };
}

export default new FileController();
