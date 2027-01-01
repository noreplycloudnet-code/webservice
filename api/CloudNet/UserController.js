import { MainDB, Methods } from "../../config/Init.js";
import _CustomerDetails from "../../model/CustomerDetails/CustomerDetails.js";
import _TelegramSession from "../../model/TelegramSession.js";
import _File from "../../model/File.js";
import _Folder from "../../model/Folder.js";
import _Share from "../../model/Share.js";

async function checkTelegramConnection(userid) {
    try {
        if (!userid) return false;
        const ObjectId = Methods.getObjectId();
        const sessionResp = await MainDB.getmenual(
            "tblcloud_telegramsession",
            new _TelegramSession(),
            [{ $match: { userid: new ObjectId(userid), status: 1 } }]
        );
        return (sessionResp?.ResultData?.length || 0) > 0;
    } catch (e) {
        console.error("Error checking telegram connection:", e);
        return false;
    }
}

function classifyFile(file) {
    const name = file?.name || "";
    const ext = (name.split(".").pop() || "").toLowerCase();
    const mime = (file?.mimetype || "").toLowerCase();

    if (["jpg", "jpeg", "png", "webp", "gif", "bmp", "svg", "heic", "heif", "raw", "cr2", "nef", "dng", "arw"].includes(ext) || mime.startsWith("image/")) {
        return "images";
    }
    if (["mp4", "mov", "mkv", "avi", "webm", "flv", "wmv", "m4v", "3gp"].includes(ext) || mime.startsWith("video/")) {
        return "videos";
    }
    if (["mp3", "wav", "ogg", "m4a", "flac", "aac", "wma"].includes(ext) || mime.startsWith("audio/")) {
        return "audio";
    }
    if (["pdf", "doc", "docx", "txt", "rtf", "odt", "pages", "md", "xls", "xlsx", "csv", "ods", "ppt", "pptx"].includes(ext) || mime.includes("pdf") || mime.includes("word") || mime.includes("document") || mime.includes("spreadsheet") || mime.includes("excel")) {
        return "documents";
    }
    if (["zip", "rar", "7z", "tar", "gz", "bz2", "iso"].includes(ext) || mime.includes("zip") || mime.includes("compressed")) {
        return "archives";
    }
    return "other";
}

function getFileTimestamp(doc) {
    const raw = doc?.createdAt || doc?.updatedAt;
    if (raw) {
        const d = new Date(raw);
        if (!isNaN(d.getTime())) return d;
    }
    // Fallback to MongoDB ObjectId timestamp when timestamps aren't populated
    if (doc?._id && typeof doc._id.getTimestamp === "function") {
        return doc._id.getTimestamp();
    }
    return null;
}

class UserController {
    me = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const ObjectId = Methods.getObjectId();

            const userResp = await MainDB.getmenual(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ $match: { _id: new ObjectId(userid) } }]
            );

            if (!userResp || userResp.ResultData.length === 0) {
                req.ResponseBody = { status: 404, message: "User not found" };
                return next();
            }

            const user = userResp.ResultData[0];
            const isTelegramConnected = await checkTelegramConnection(userid);

            req.ResponseBody = {
                status: 200,
                message: "User fetched successfully",
                data: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    number: user.number,
                    telegramConnected: isTelegramConnected
                }
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to fetch user", err: error };
            next();
        }
    };

    updateProfile = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const { name, number } = req.body;

            const updateData = {};
            if (name) updateData.name = name;
            if (number) updateData.number = number;

            if (Object.keys(updateData).length > 0) {
                await MainDB.UpdateById("tblcloud_customerdetails", userid, updateData);
            }

            req.ResponseBody = {
                status: 200,
                message: "Profile updated successfully",
                data: null
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to update profile", err: error };
            next();
        }
    };

    dashboard = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const ObjectId = Methods.getObjectId();
            const userObjId = new ObjectId(userid);

            // Fetch all analytics inputs in parallel (always excluding hidden vault files)
            const [
                userResp,
                isTelegramConnected,
                filesResp,
                foldersResp,
                sharedWithMeResp,
                sharedByMeResp
            ] = await Promise.all([
                MainDB.getmenual("tblcloud_customerdetails", new _CustomerDetails(), [
                    { $match: { _id: userObjId } }
                ]),
                checkTelegramConnection(userid),
                MainDB.getmenual("tblcloud_files", new _File(), [
                    { $match: { userId: userObjId, isHidden: { $ne: 1 } } }
                ]),
                MainDB.getmenual("tblcloud_folders", new _Folder(), [
                    { $match: { userId: userObjId } }
                ]),
                MainDB.getmenual("tblcloud_shares", new _Share(), [
                    { $match: { sharedWithUserId: userObjId, canView: { $ne: false } } }
                ]),
                MainDB.getmenual("tblcloud_shares", new _Share(), [
                    { $match: { ownerId: userObjId } }
                ])
            ]);

            const user = userResp?.ResultData?.[0] || {};
            const allFiles = filesResp?.ResultData || [];
            const allFolders = foldersResp?.ResultData || [];
            const sharedWithMe = sharedWithMeResp?.ResultData || [];
            const sharedByMe = sharedByMeResp?.ResultData || [];

            const activeFiles = allFiles.filter(f => f.isDeleted === 0);
            const deletedFiles = allFiles.filter(f => f.isDeleted === 1);
            const activeFolders = allFolders.filter(f => f.isDeleted === 0);
            const deletedFolders = allFolders.filter(f => f.isDeleted === 1);

            const usedBytes = activeFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
            const binBytes = deletedFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
            const starredFiles = activeFiles.filter(f => f.isStarred === 1);
            const starredBytes = starredFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
            const starredCount =
                starredFiles.length +
                activeFolders.filter(f => f.isStarred === 1).length;

            // Storage breakdown by category
            const categoryLabels = {
                images: "Images",
                videos: "Videos",
                audio: "Audio",
                documents: "Documents",
                archives: "Archives",
                other: "Other"
            };
            const buckets = Object.fromEntries(
                Object.keys(categoryLabels).map(k => [k, { key: k, label: categoryLabels[k], count: 0, bytes: 0 }])
            );
            for (const f of activeFiles) {
                const cat = classifyFile(f);
                buckets[cat].count += 1;
                buckets[cat].bytes += Number(f.size) || 0;
            }
            const categoryBreakdown = Object.values(buckets)
                .map(b => ({
                    ...b,
                    percent: usedBytes > 0 ? Number(((b.bytes / usedBytes) * 100).toFixed(1)) : 0
                }))
                .sort((a, b) => b.bytes - a.bytes || b.count - a.count);

            // Last 7 days upload activity
            const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const activityMap = new Map();
            const uploadActivity = [];
            for (let i = 6; i >= 0; i--) {
                const d = new Date(today);
                d.setDate(today.getDate() - i);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                const entry = { date: key, label: i === 0 ? "Today" : dayNames[d.getDay()], count: 0, bytes: 0 };
                activityMap.set(key, entry);
                uploadActivity.push(entry);
            }
            for (const f of activeFiles) {
                const ts = getFileTimestamp(f);
                if (!ts) continue;
                const key = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, "0")}-${String(ts.getDate()).padStart(2, "0")}`;
                const bucket = activityMap.get(key);
                if (bucket) {
                    bucket.count += 1;
                    bucket.bytes += Number(f.size) || 0;
                }
            }

            // Week-over-week upload comparison (last 7d vs previous 7d)
            const nowMs = Date.now();
            const DAY_MS = 24 * 60 * 60 * 1000;
            let filesAddedThisWeek = 0;
            let filesAddedLastWeek = 0;
            for (const f of activeFiles) {
                const ts = getFileTimestamp(f);
                if (!ts) continue;
                const ageMs = nowMs - ts.getTime();
                if (ageMs >= 0 && ageMs < 7 * DAY_MS) filesAddedThisWeek++;
                else if (ageMs >= 7 * DAY_MS && ageMs < 14 * DAY_MS) filesAddedLastWeek++;
            }

            // Last 6 months upload activity
            const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            const monthlyMap = new Map();
            const monthlyActivity = [];
            const nowDate = new Date();
            for (let i = 5; i >= 0; i--) {
                const d = new Date(nowDate.getFullYear(), nowDate.getMonth() - i, 1);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
                const entry = { key, label: monthNames[d.getMonth()], year: d.getFullYear(), count: 0, bytes: 0 };
                monthlyMap.set(key, entry);
                monthlyActivity.push(entry);
            }
            for (const f of activeFiles) {
                const ts = getFileTimestamp(f);
                if (!ts) continue;
                const key = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, "0")}`;
                const bucket = monthlyMap.get(key);
                if (bucket) {
                    bucket.count += 1;
                    bucket.bytes += Number(f.size) || 0;
                }
            }

            // Top folders by storage bytes (direct files)
            const folderStatsMap = new Map();
            for (const folder of activeFolders) {
                folderStatsMap.set(folder._id.toString(), {
                    _id: folder._id,
                    name: folder.name,
                    color: folder.color || null,
                    fileCount: 0,
                    bytes: 0
                });
            }
            for (const f of activeFiles) {
                const pid = f.parentFolderId ? f.parentFolderId.toString() : null;
                if (pid && folderStatsMap.has(pid)) {
                    const entry = folderStatsMap.get(pid);
                    entry.fileCount += 1;
                    entry.bytes += Number(f.size) || 0;
                }
            }
            const topFolders = Array.from(folderStatsMap.values())
                .filter(f => f.fileCount > 0)
                .sort((a, b) => b.bytes - a.bytes || b.fileCount - a.fileCount)
                .slice(0, 5);

            // Top file extensions by storage bytes
            const extMap = new Map();
            for (const f of activeFiles) {
                const parts = String(f.name || "").split(".");
                const ext = parts.length > 1 ? parts.pop().toUpperCase().slice(0, 8) : "OTHER";
                if (!extMap.has(ext)) {
                    extMap.set(ext, { ext, count: 0, bytes: 0 });
                }
                const entry = extMap.get(ext);
                entry.count += 1;
                entry.bytes += Number(f.size) || 0;
            }
            const topExtensions = Array.from(extMap.values())
                .sort((a, b) => b.bytes - a.bytes || b.count - a.count)
                .slice(0, 6);

            const avgFileSize = activeFiles.length > 0 ? Math.round(usedBytes / activeFiles.length) : 0;
            const splitFilesCount = activeFiles.filter(f => Boolean(f.isSplit)).length;

            // Recent files (latest 8) & largest files (top 5)
            const recentFiles = [...activeFiles]
                .sort((a, b) => {
                    const ta = getFileTimestamp(a)?.getTime() || 0;
                    const tb = getFileTimestamp(b)?.getTime() || 0;
                    return tb - ta;
                })
                .slice(0, 8);

            const largestFiles = [...activeFiles]
                .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))
                .slice(0, 5);

            req.ResponseBody = {
                status: 200,
                message: "Dashboard fetched successfully",
                data: {
                    telegramConnected: isTelegramConnected,
                    user: {
                        name: user.name || "",
                        email: user.email || "",
                        number: user.number || ""
                    },
                    storageStats: {
                        totalFiles: activeFiles.length,
                        totalFolders: activeFolders.length,
                        usedBytes,
                        totalBytes: 0, // Unlimited on Telegram
                        starredCount,
                        starredBytes,
                        sharedWithMeCount: sharedWithMe.length,
                        sharedByMeCount: sharedByMe.length,
                        binCount: deletedFiles.length + deletedFolders.length,
                        binBytes,
                        avgFileSize,
                        splitFilesCount,
                        filesAddedThisWeek,
                        filesAddedLastWeek
                    },
                    categoryBreakdown,
                    uploadActivity,
                    monthlyActivity,
                    topFolders,
                    topExtensions,
                    recentFiles,
                    largestFiles
                }
            };
            next();
        } catch (error) {
            console.error("Dashboard error:", error);
            req.ResponseBody = { status: 500, message: "Failed to fetch dashboard", err: error };
            next();
        }
    };
}

export default new UserController();
