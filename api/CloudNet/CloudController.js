import { MainDB, Methods } from "../../config/Init.js";
import _Folder from "../../model/Folder.js";
import _File from "../../model/File.js";
import _Share from "../../model/Share.js";

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

class CloudController {
    async healthCheck(req, res, next) {
        try {
            req.ResponseBody = {
                status: 200,
                message: "Cloud.net module is active",
                data: null
            };
            next();
        } catch (err) {
            req.ResponseBody = { status: 500, message: "Internal Server Error", err };
            next();
        }
    }

    search = async (req, res, next) => {
        try {
            const rawQuery = String(req.query.q || "").trim();
            if (!rawQuery) {
                req.ResponseBody = {
                    status: 200,
                    message: "Empty search query",
                    data: {
                        files: [],
                        folders: [],
                        sharedFiles: [],
                        sharedFolders: [],
                        deletedFiles: [],
                        deletedFolders: []
                    }
                };
                return next();
            }

            const ObjectId = Methods.getObjectId();
            const userid = req.headers.uid;
            const userObjectId = new ObjectId(userid);
            const nameRegex = { $regex: escapeRegex(rawQuery), $options: "i" };

            // Query own active + deleted items and direct shares in parallel (never leak hidden vault files)
            const [ownFoldersResp, ownFilesResp, sharesResp] = await Promise.all([
                MainDB.getmenual("tblcloud_folders", new _Folder(), [
                    { $match: { userId: userObjectId, name: nameRegex } },
                    { $sort: { isDeleted: 1, name: 1 } },
                    { $limit: 40 }
                ]),
                MainDB.getmenual("tblcloud_files", new _File(), [
                    { $match: { userId: userObjectId, isHidden: { $ne: 1 }, name: nameRegex } },
                    { $sort: { isDeleted: 1, name: 1 } },
                    { $limit: 50 }
                ]),
                MainDB.getmenual("tblcloud_shares", new _Share(), [
                    { $match: { sharedWithUserId: userObjectId, canView: { $ne: false } } }
                ])
            ]);

            const ownFolders = ownFoldersResp?.ResultData || [];
            const ownFiles = ownFilesResp?.ResultData || [];
            const shares = sharesResp?.ResultData || [];

            const folders = ownFolders.filter(f => f.isDeleted === 0).slice(0, 15);
            const deletedFolders = ownFolders.filter(f => f.isDeleted === 1).slice(0, 15);
            const files = ownFiles.filter(f => f.isDeleted === 0).slice(0, 20);
            const deletedFiles = ownFiles.filter(f => f.isDeleted === 1).slice(0, 20);

            // Resolve shared folders (including nested subfolders) and shared files
            const sharedFolderPermMap = new Map(); // idStr -> { canDownload }
            const sharedFilePermMap = new Map(); // idStr -> { canDownload }
            const rootSharedFolderIds = [];
            const directSharedFileIds = [];

            for (const s of shares) {
                const idStr = s.itemId?.toString();
                if (!idStr) continue;
                const perm = { canDownload: s.canDownload !== false };
                if (s.itemType === "folder") {
                    if (!sharedFolderPermMap.has(idStr)) {
                        sharedFolderPermMap.set(idStr, perm);
                        rootSharedFolderIds.push(new ObjectId(idStr));
                    }
                } else if (s.itemType === "file") {
                    if (!sharedFilePermMap.has(idStr)) {
                        sharedFilePermMap.set(idStr, perm);
                        directSharedFileIds.push(new ObjectId(idStr));
                    }
                }
            }

            // Expand shared root folders BFS (capped for fast response)
            const allAccessibleFolderIds = [...rootSharedFolderIds];
            const visitedFolderIds = new Set(rootSharedFolderIds.map(id => id.toString()));
            let frontier = [...rootSharedFolderIds];
            let depth = 0;

            while (frontier.length > 0 && depth < 5 && visitedFolderIds.size < 200) {
                depth++;
                const subResp = await MainDB.getmenual("tblcloud_folders", new _Folder(), [
                    { $match: { parentFolderId: { $in: frontier }, isDeleted: 0 } }
                ]);
                const subs = subResp?.ResultData || [];
                const nextFrontier = [];
                for (const sub of subs) {
                    const subIdStr = sub._id?.toString();
                    if (!subIdStr || visitedFolderIds.has(subIdStr)) continue;
                    visitedFolderIds.add(subIdStr);
                    const parentPerm = sharedFolderPermMap.get(sub.parentFolderId?.toString()) || { canDownload: true };
                    sharedFolderPermMap.set(subIdStr, parentPerm);
                    const oid = new ObjectId(subIdStr);
                    allAccessibleFolderIds.push(oid);
                    nextFrontier.push(oid);
                }
                frontier = nextFrontier;
            }

            let sharedFolders = [];
            let sharedFiles = [];

            const sharedQueries = [];
            if (allAccessibleFolderIds.length > 0) {
                sharedQueries.push(
                    MainDB.getmenual("tblcloud_folders", new _Folder(), [
                        { $match: { _id: { $in: allAccessibleFolderIds }, isDeleted: 0, name: nameRegex } },
                        { $sort: { name: 1 } },
                        { $limit: 15 }
                    ]).then(r => {
                        sharedFolders = (r?.ResultData || []).map(f => ({
                            ...f,
                            canDownload: sharedFolderPermMap.get(f._id?.toString())?.canDownload !== false
                        }));
                    })
                );
            }

            const sharedFileOr = [];
            if (directSharedFileIds.length > 0) {
                sharedFileOr.push({ _id: { $in: directSharedFileIds } });
            }
            if (allAccessibleFolderIds.length > 0) {
                sharedFileOr.push({ parentFolderId: { $in: allAccessibleFolderIds } });
            }
            if (sharedFileOr.length > 0) {
                sharedQueries.push(
                    MainDB.getmenual("tblcloud_files", new _File(), [
                        { $match: { $or: sharedFileOr, isDeleted: 0, isHidden: { $ne: 1 }, name: nameRegex } },
                        { $sort: { name: 1 } },
                        { $limit: 20 }
                    ]).then(r => {
                        sharedFiles = (r?.ResultData || []).map(f => {
                            const directPerm = sharedFilePermMap.get(f._id?.toString());
                            const folderPerm = sharedFolderPermMap.get(f.parentFolderId?.toString());
                            return {
                                ...f,
                                canDownload: directPerm ? directPerm.canDownload : (folderPerm ? folderPerm.canDownload : true)
                            };
                        });
                    })
                );
            }

            if (sharedQueries.length > 0) {
                await Promise.all(sharedQueries);
            }

            // Build folder ancestor path lookup for all matched items
            const folderMap = new Map(); // idStr -> { name, parentFolderId }
            const registerFolder = (f) => {
                if (f?._id) {
                    folderMap.set(f._id.toString(), {
                        name: f.name,
                        parentFolderId: f.parentFolderId ? f.parentFolderId.toString() : null
                    });
                }
            };
            for (const f of [...folders, ...deletedFolders, ...sharedFolders]) {
                registerFolder(f);
            }

            const getParentIdsToFetch = () => {
                const missing = new Set();
                for (const item of [...folders, ...deletedFolders, ...files, ...deletedFiles, ...sharedFolders, ...sharedFiles]) {
                    const pid = item.parentFolderId ? item.parentFolderId.toString() : null;
                    if (pid && !folderMap.has(pid)) missing.add(pid);
                }
                for (const meta of folderMap.values()) {
                    if (meta.parentFolderId && !folderMap.has(meta.parentFolderId)) {
                        missing.add(meta.parentFolderId);
                    }
                }
                return Array.from(missing);
            };

            let ancestorDepth = 0;
            while (ancestorDepth < 8) {
                const missingIds = getParentIdsToFetch();
                if (missingIds.length === 0) break;
                ancestorDepth++;
                const validOids = missingIds.filter(id => /^[a-f0-9]{24}$/i.test(id)).map(id => new ObjectId(id));
                if (validOids.length === 0) break;
                const ancResp = await MainDB.getmenual("tblcloud_folders", new _Folder(), [
                    { $match: { _id: { $in: validOids } } }
                ]);
                const ancDocs = ancResp?.ResultData || [];
                if (ancDocs.length === 0) break;
                for (const doc of ancDocs) registerFolder(doc);
            }

            const buildPath = (parentFolderId, rootLabel) => {
                const segments = [];
                const seen = new Set();
                let currentId = parentFolderId ? parentFolderId.toString() : null;
                while (currentId && !seen.has(currentId)) {
                    seen.add(currentId);
                    const meta = folderMap.get(currentId);
                    if (!meta) break;
                    segments.unshift(meta.name);
                    currentId = meta.parentFolderId;
                }
                return [rootLabel, ...segments].join(" / ");
            };

            const attachPath = (list, rootLabel) =>
                list.map(item => ({
                    ...item,
                    path: buildPath(item.parentFolderId, rootLabel)
                }));

            req.ResponseBody = {
                status: 200,
                message: "Search completed",
                data: {
                    files: attachPath(files, "My Drive"),
                    folders: attachPath(folders, "My Drive"),
                    sharedFiles: attachPath(sharedFiles, "Shared with me"),
                    sharedFolders: attachPath(sharedFolders, "Shared with me"),
                    deletedFiles: attachPath(deletedFiles, "Bin"),
                    deletedFolders: attachPath(deletedFolders, "Bin")
                }
            };
            next();
        } catch (error) {
            console.error("Search error:", error);
            req.ResponseBody = { status: 500, message: "Search failed", err: error?.message || error };
            next();
        }
    };
}

export default new CloudController();
