import { MainDB, Methods } from "../../config/Init.js";
import _Folder from "../../model/Folder.js";
import _File from "../../model/File.js";
import ShareController from "./ShareController.js";
import FileController from "./FileController.js";
import archiver from "archiver";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.join(__dirname, '../../uploads');
const thumbDir = path.join(uploadDir, 'thumbnails');
const cacheDir = path.join(uploadDir, 'cache');

class FolderController {
    
    // Helper function to recursively find all subfolders
    _getAllSubfolderIds = async (folderId, userId) => {
        const ObjectId = Methods.getObjectId();
        const ids = [];
        const queue = [new ObjectId(folderId)];

        while (queue.length > 0) {
            const currentId = queue.shift();
            ids.push(currentId);

            const subfolders = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: { parentFolderId: currentId, isDeleted: 0 } }]
            );

            if (subfolders.ResultData && subfolders.ResultData.length > 0) {
                for (const sub of subfolders.ResultData) {
                    queue.push(sub._id);
                }
            }
        }
        return ids;
    }

    createFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { name, parentFolderId } = req.body;

            if (!name) {
                req.ResponseBody = { status: 400, message: "Folder name is required" };
                return next();
            }

            const folderData = {
                name,
                parentFolderId: parentFolderId ? new ObjectId(parentFolderId) : null,
                userId: new ObjectId(userid),
                isDeleted: 0,
                deletedAt: null
            };

            const result = await MainDB.executedata('i', new _Folder(), 'tblcloud_folders', folderData);

            if (result.status === 200) {
                req.ResponseBody = { status: 200, message: "Folder created successfully", data: result.data };
            } else {
                req.ResponseBody = { status: result.status, message: result.message };
            }
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to create folder", err: error };
            next();
        }
    }

    getFolders = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { parentFolderId } = req.query;

            const matchQuery = {
                userId: new ObjectId(userid),
                isDeleted: 0,
                parentFolderId: parentFolderId && parentFolderId !== 'null' ? new ObjectId(parentFolderId) : null
            };

            const filesMatchQuery = {
                isDeleted: 0,
                isHidden: { $ne: 1 },
                parentFolderId: parentFolderId && parentFolderId !== 'null' ? new ObjectId(parentFolderId) : null
            };
            if (!parentFolderId || parentFolderId === 'null') {
                filesMatchQuery.userId = new ObjectId(userid);
            } else {
                filesMatchQuery.$or = [
                    { userId: new ObjectId(userid) },
                    { parentFolderId: new ObjectId(parentFolderId) }
                ];
            }

            const foldersResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: matchQuery }, { $sort: { isPinned: -1, name: 1 } }]
            );

            const filesResp = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [{ $match: filesMatchQuery }, { $sort: { name: 1 } }]
            );

            req.ResponseBody = {
                status: 200,
                message: "Items fetched successfully",
                data: {
                    folders: foldersResp.ResultData || [],
                    files: filesResp.ResultData || []
                }
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to fetch folders", err: error };
            next();
        }
    }

    getBreadcrumbs = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const folderId = req.body.folderId || req.query.folderId;

            let breadcrumbs = [];
            let currentId = folderId;

            while (currentId && currentId !== 'null') {
                const folderResp = await MainDB.getmenual(
                    "tblcloud_folders",
                    new _Folder(),
                    [{ $match: { _id: new ObjectId(currentId), userId: new ObjectId(userid), isDeleted: 0 } }]
                );

                if (folderResp.ResultData && folderResp.ResultData.length > 0) {
                    const folder = folderResp.ResultData[0];
                    breadcrumbs.unshift({ _id: folder._id, name: folder.name });
                    currentId = folder.parentFolderId;
                } else {
                    break;
                }
            }

            req.ResponseBody = {
                status: 200,
                message: "Breadcrumbs fetched successfully",
                data: breadcrumbs
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to fetch breadcrumbs", err: error };
            next();
        }
    }

    renameFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId, name } = req.body;

            if (!name) {
                req.ResponseBody = { status: 400, message: "Folder name is required" };
                return next();
            }

            const updateResp = await MainDB.Update(
                "tblcloud_folders",
                new _Folder(),
                [{ _id: new ObjectId(folderId), userId: new ObjectId(userid) }, { name }]
            );

            req.ResponseBody = updateResp;
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to rename folder", err: error };
            next();
        }
    }

    deleteFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId } = req.body;

            // Find all subfolder IDs recursively
            const allFolderIds = await this._getAllSubfolderIds(folderId, userid);

            // Soft delete all in one go and record deletion time
            const result = await MainDB.UpdateMany(
                "tblcloud_folders",
                new _Folder(),
                [
                    { _id: { $in: allFolderIds }, userId: new ObjectId(userid) },
                    { $set: { isDeleted: 1, deletedAt: new Date() } }
                ]
            );

            req.ResponseBody = { status: 200, message: "Folder and contents moved to bin", data: result };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to delete folder", err: error };
            next();
        }
    }

    moveFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid || req.userauth?.data?.uid;
            const { folderId, targetFolderId } = req.body;

            const isValidTarget = targetFolderId && targetFolderId !== 'ROOT' && targetFolderId !== 'null' && targetFolderId !== 'undefined';
            const targetObjectId = isValidTarget ? new ObjectId(targetFolderId) : null;

            if (targetObjectId && folderId === targetObjectId.toString()) {
                req.ResponseBody = { status: 400, message: "Cannot move a folder into itself" };
                return next();
            }

            if (targetObjectId) {
                const allSubfolderIds = await this._getAllSubfolderIds(folderId, userid);
                if (allSubfolderIds.some(id => id.toString() === targetObjectId.toString())) {
                    req.ResponseBody = { status: 400, message: "Cannot move a folder into its own subfolder" };
                    return next();
                }
            }

            const updateResp = await MainDB.Update(
                "tblcloud_folders",
                new _Folder(),
                [
                    { _id: new ObjectId(folderId), userId: new ObjectId(userid) },
                    { parentFolderId: targetObjectId }
                ]
            );

            req.ResponseBody = { status: 200, message: "Folder moved successfully", data: updateResp.data };
            next();
        } catch (error) {
            console.error("Move folder error:", error);
            req.ResponseBody = { status: 500, message: "Failed to move folder", err: error };
            next();
        }
    }

    downloadFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId } = req.body;
            
            const folderResp = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: { _id: new ObjectId(folderId), isDeleted: 0 } }]
            );
            
            if (!folderResp.ResultData || folderResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: "Folder not found" };
                return next();
            }

            const folderItem = folderResp.ResultData[0];
            if (userid && folderItem.userId?.toString() !== userid.toString()) {
                const folderPerms = await ShareController._getFolderSharePermissions(folderId, userid);
                if (folderPerms && folderPerms.canDownload === false) {
                    req.ResponseBody = { status: 403, message: "Download permission has been disabled for this folder." };
                    return next();
                }
            }

            const rootFolderName = folderItem.name;

            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${rootFolderName}.zip"`);
            
            const archive = archiver('zip', { zlib: { level: 9 } });
            archive.on('error', function(err) {
                throw err;
            });
            
            archive.pipe(res);
            
            const addFolderToArchive = async (currentId, currentPath) => {
                archive.append('', { name: `${currentPath}/` });

                const subfolders = await MainDB.getmenual(
                    "tblcloud_folders",
                    new _Folder(),
                    [{ $match: { parentFolderId: new ObjectId(currentId), isDeleted: 0 } }]
                );
                
                if (subfolders.ResultData && subfolders.ResultData.length > 0) {
                    for (const sub of subfolders.ResultData) {
                        await addFolderToArchive(sub._id, `${currentPath}/${sub.name}`);
                    }
                }
            };
            
            await addFolderToArchive(folderId, rootFolderName);
            await archive.finalize();
        } catch (error) {
            console.error("ZIP Generation Error", error);
            if (!res.headersSent) {
                req.ResponseBody = { status: 500, message: "Failed to generate ZIP", err: error };
                return next();
            }
        }
    }

    // --- Trash Endpoints ---
    getTrash = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;

            const trashFolders = await MainDB.getmenual(
                "tblcloud_folders",
                new _Folder(),
                [{ $match: { userId: new ObjectId(userid), isDeleted: 1 } }]
            );

            const trashFiles = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [{ $match: { userId: new ObjectId(userid), isDeleted: 1, isHidden: { $ne: 1 } } }]
            );

            const rawFolders = trashFolders.ResultData || [];
            const rawFiles = trashFiles.ResultData || [];

            const merged = [
                ...rawFolders.map(f => ({ ...f, type: 'folder' })),
                ...rawFiles.map(f => ({ ...f, type: 'file' }))
            ];

            const MS_PER_DAY = 1000 * 60 * 60 * 24;
            const itemsWithDays = merged.map(f => {
                let remainingDays = 30;
                if (f.deletedAt) {
                    const daysPassed = Math.floor((new Date() - new Date(f.deletedAt)) / MS_PER_DAY);
                    remainingDays = Math.max(0, 30 - daysPassed);
                }
                return { ...f, remainingDays };
            });

            // Sort by deletedAt descending
            itemsWithDays.sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));

            req.ResponseBody = {
                status: 200,
                message: "Trash fetched successfully",
                data: itemsWithDays
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to fetch trash", err: error };
            next();
        }
    }

    recoverFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId } = req.body;

            // In our current design, we can just recover the folder itself and its subfolders
            // Wait, we can't just use `_getAllSubfolderIds` because it filters by `isDeleted: 0`
            // Let's write a special recursive fetch for deleted items
            
            const ids = [];
            const queue = [new ObjectId(folderId)];

            while (queue.length > 0) {
                const currentId = queue.shift();
                ids.push(currentId);

                const subfolders = await MainDB.getmenual(
                    "tblcloud_folders",
                    new _Folder(),
                    [{ $match: { parentFolderId: currentId, userId: new ObjectId(userid), isDeleted: 1 } }]
                );

                if (subfolders.ResultData && subfolders.ResultData.length > 0) {
                    for (const sub of subfolders.ResultData) {
                        queue.push(sub._id);
                    }
                }
            }

            const result = await MainDB.UpdateMany(
                "tblcloud_folders",
                new _Folder(),
                [
                    { _id: { $in: ids }, userId: new ObjectId(userid) },
                    { $set: { isDeleted: 0, deletedAt: null } }
                ]
            );

            req.ResponseBody = { status: 200, message: "Folder recovered", data: result };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to recover folder", err: error };
            next();
        }
    }

    permanentDeleteFolder = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const { folderId } = req.body;

            // Recursive fetch for deleted items
            const ids = [];
            const queue = [new ObjectId(folderId)];

            while (queue.length > 0) {
                const currentId = queue.shift();
                ids.push(currentId);

                const subfolders = await MainDB.getmenual(
                    "tblcloud_folders",
                    new _Folder(),
                    [{ $match: { parentFolderId: currentId, userId: new ObjectId(userid), isDeleted: 1 } }]
                );

                if (subfolders.ResultData && subfolders.ResultData.length > 0) {
                    for (const sub of subfolders.ResultData) {
                        queue.push(sub._id);
                    }
                }
            }

            const result = await MainDB.DeleteMany(
                "tblcloud_folders",
                new _Folder(),
                { _id: { $in: ids }, userId: new ObjectId(userid) }
            );

            req.ResponseBody = { status: 200, message: "Folder permanently deleted", data: result };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to delete permanently", err: error };
            next();
        }
    }

    emptyBin = async (req, res, next) => {
        try {
            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const userObjectId = new ObjectId(userid);

            // Fetch all non-hidden deleted files so we can also clean up Telegram messages & local cache
            const deletedFilesResp = await MainDB.getmenual(
                "tblcloud_files",
                new _File(),
                [{ $match: { userId: userObjectId, isDeleted: 1, isHidden: { $ne: 1 } } }]
            );
            const deletedFiles = deletedFilesResp?.ResultData || [];

            // Collect Telegram message IDs (including split parts)
            const msgIds = [];
            for (const fileItem of deletedFiles) {
                if (fileItem.isSplit && Array.isArray(fileItem.parts) && fileItem.parts.length > 0) {
                    for (const p of fileItem.parts) {
                        if (p.telegramMessageId && !msgIds.includes(p.telegramMessageId)) {
                            msgIds.push(p.telegramMessageId);
                        }
                    }
                }
                if (fileItem.telegramMessageId && !msgIds.includes(fileItem.telegramMessageId)) {
                    msgIds.push(fileItem.telegramMessageId);
                }

                // Clean up cached files/thumbnails
                const thumbPath = path.join(thumbDir, `${fileItem._id}.jpg`);
                const cachePath = path.join(cacheDir, `${fileItem._id}`);
                if (fs.existsSync(thumbPath)) {
                    try { fs.unlinkSync(thumbPath); } catch (_) {}
                }
                if (fs.existsSync(cachePath)) {
                    try { fs.unlinkSync(cachePath); } catch (_) {}
                }
                if (fileItem.url && fileItem.url.startsWith('/uploads/')) {
                    const filePath = path.join(__dirname, '../../..', fileItem.url);
                    if (fs.existsSync(filePath)) {
                        try { fs.unlinkSync(filePath); } catch (_) {}
                    }
                }
            }

            if (msgIds.length > 0) {
                try {
                    const client = await FileController._getTelegramClient(userid);
                    try {
                        // Delete in batches of 100 per Telegram API limit
                        for (let i = 0; i < msgIds.length; i += 100) {
                            await client.deleteMessages("me", msgIds.slice(i, i + 100), { revoke: true });
                        }
                    } finally {
                        await FileController._closeClient(client);
                    }
                } catch (tgErr) {
                    console.error("Failed to delete bin files from Telegram:", tgErr?.message || tgErr);
                }
            }

            if (deletedFiles.length > 0) {
                const fileIds = deletedFiles.map(f => f._id);
                await MainDB.DeleteMany(
                    "tblcloud_files",
                    new _File(),
                    { _id: { $in: fileIds }, userId: userObjectId }
                );
            }

            await MainDB.DeleteMany(
                "tblcloud_folders",
                new _Folder(),
                { userId: userObjectId, isDeleted: 1 }
            );

            req.ResponseBody = { status: 200, message: "Bin emptied successfully" };
            next();
        } catch (error) {
            console.error("Empty bin error:", error);
            req.ResponseBody = { status: 500, message: "Failed to empty bin", err: error };
            next();
        }
    }

    updateFolderColor = async (req, res, next) => {
        try {
            const { folderId, color } = req.body;
            const userid = req.headers.uid;
            const ObjectId = Methods.getObjectId();

            if (!folderId) {
                req.ResponseBody = { status: 400, message: "Folder ID is required" };
                return next();
            }

            const result = await MainDB.Update(
                "tblcloud_folders",
                new _Folder(),
                [
                    { _id: new ObjectId(folderId), userId: new ObjectId(userid) },
                    { $set: { color: color || null } }
                ]
            );

            req.ResponseBody = { status: 200, message: "Folder color updated successfully", data: result.data };
            next();
        } catch (error) {
            console.error("Failed to update folder color:", error);
            req.ResponseBody = { status: 500, message: "Failed to update folder color", err: error.message };
            next();
        }
    }

    togglePinFolder = async (req, res, next) => {
        try {
            const { folderId, isPinned } = req.body;
            const userid = req.headers.uid;
            const ObjectId = Methods.getObjectId();

            if (!folderId) {
                req.ResponseBody = { status: 400, message: "Folder ID is required" };
                return next();
            }

            const result = await MainDB.Update(
                "tblcloud_folders",
                new _Folder(),
                [
                    { _id: new ObjectId(folderId), userId: new ObjectId(userid) },
                    { $set: { isPinned: isPinned ? 1 : 0 } }
                ]
            );

            req.ResponseBody = {
                status: 200,
                message: `Folder ${isPinned ? 'pinned to top' : 'unpinned'} successfully`,
                data: result.data
            };
            next();
        } catch (error) {
            console.error("Failed to toggle pin folder:", error);
            req.ResponseBody = { status: 500, message: "Failed to update folder pin status", err: error.message };
            next();
        }
    }
}

export default new FolderController();
