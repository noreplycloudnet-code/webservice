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
                    createdAt: user.createdAt || (user._id?.getTimestamp ? user._id.getTimestamp() : null),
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
            const ObjectId = Methods.getObjectId();
            const { name, number } = req.body || {};

            const updateData = {};
            if (typeof name === "string" && name.trim()) {
                updateData.name = name.trim();
            }
            if (typeof number === "string") {
                updateData.number = number.trim();
            }

            if (Object.keys(updateData).length === 0) {
                req.ResponseBody = { status: 400, message: "No valid fields to update" };
                return next();
            }

            await MainDB.Update(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ _id: new ObjectId(userid) }, { $set: updateData }]
            );

            const userResp = await MainDB.getmenual(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ $match: { _id: new ObjectId(userid) } }]
            );
            const updatedUser = userResp?.ResultData?.[0];

            req.ResponseBody = {
                status: 200,
                message: "Profile updated successfully",
                data: updatedUser
                    ? {
                        id: updatedUser._id,
                        name: updatedUser.name,
                        email: updatedUser.email,
                        number: updatedUser.number,
                        createdAt: updatedUser.createdAt || (updatedUser._id?.getTimestamp ? updatedUser._id.getTimestamp() : null)
                    }
                    : null
            };
            next();
        } catch (error) {
            console.error("Update profile error:", error);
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

            // 1. File size distribution buckets
            const MB = 1024 * 1024;
            const GB = 1024 * MB;
            const sizeBucketsDef = [
                { key: "tiny", label: "< 1 MB", min: 0, max: MB },
                { key: "small", label: "1–10 MB", min: MB, max: 10 * MB },
                { key: "medium", label: "10–100 MB", min: 10 * MB, max: 100 * MB },
                { key: "large", label: "100 MB–1 GB", min: 100 * MB, max: GB },
                { key: "xlarge", label: "> 1 GB", min: GB, max: Infinity }
            ];
            const sizeBuckets = sizeBucketsDef.map(b => ({ key: b.key, label: b.label, count: 0, bytes: 0, percent: 0 }));
            for (const f of activeFiles) {
                const sz = Number(f.size) || 0;
                const idx = sizeBucketsDef.findIndex(b => sz >= b.min && sz < b.max);
                const bucket = sizeBuckets[idx >= 0 ? idx : 0];
                bucket.count += 1;
                bucket.bytes += sz;
            }
            for (const b of sizeBuckets) {
                b.percent = usedBytes > 0 ? Number(((b.bytes / usedBytes) * 100).toFixed(1)) : 0;
            }

            // 2. File age breakdown
            const ageBucketsDef = [
                { key: "week", label: "< 7 days", min: 0, max: 7 * DAY_MS },
                { key: "month", label: "7–30 days", min: 7 * DAY_MS, max: 30 * DAY_MS },
                { key: "halfYear", label: "1–6 months", min: 30 * DAY_MS, max: 180 * DAY_MS },
                { key: "year", label: "6–12 months", min: 180 * DAY_MS, max: 365 * DAY_MS },
                { key: "older", label: "> 1 year", min: 365 * DAY_MS, max: Infinity }
            ];
            const ageBuckets = ageBucketsDef.map(b => ({ key: b.key, label: b.label, count: 0, bytes: 0, percent: 0 }));
            let oldestFileTs = null;
            let newestFileTs = null;
            for (const f of activeFiles) {
                const ts = getFileTimestamp(f);
                if (!ts) continue;
                const ms = ts.getTime();
                if (oldestFileTs === null || ms < oldestFileTs) oldestFileTs = ms;
                if (newestFileTs === null || ms > newestFileTs) newestFileTs = ms;
                const age = Math.max(0, nowMs - ms);
                const idx = ageBucketsDef.findIndex(b => age >= b.min && age < b.max);
                const bucket = ageBuckets[idx >= 0 ? idx : ageBuckets.length - 1];
                bucket.count += 1;
                bucket.bytes += Number(f.size) || 0;
            }
            for (const b of ageBuckets) {
                b.percent = activeFiles.length > 0 ? Number(((b.count / activeFiles.length) * 100).toFixed(1)) : 0;
            }

            // 3. 12-week upload heatmap (84 days) + streak + busiest day
            const heatmapMap = new Map();
            const uploadHeatmap = [];
            for (let i = 83; i >= 0; i--) {
                const d = new Date(today);
                d.setDate(today.getDate() - i);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                const entry = {
                    date: key,
                    label: `${monthNames[d.getMonth()]} ${d.getDate()}`,
                    dow: d.getDay(),
                    count: 0,
                    bytes: 0
                };
                heatmapMap.set(key, entry);
                uploadHeatmap.push(entry);
            }
            const weekdayDistribution = dayNames.map((label, day) => ({ day, label, count: 0, bytes: 0 }));
            const hourCounts = new Array(24).fill(0);
            for (const f of activeFiles) {
                const ts = getFileTimestamp(f);
                if (!ts) continue;
                const sz = Number(f.size) || 0;
                const key = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, "0")}-${String(ts.getDate()).padStart(2, "0")}`;
                const hBucket = heatmapMap.get(key);
                if (hBucket) {
                    hBucket.count += 1;
                    hBucket.bytes += sz;
                }
                const wd = ts.getDay();
                weekdayDistribution[wd].count += 1;
                weekdayDistribution[wd].bytes += sz;
                hourCounts[ts.getHours()] += 1;
            }

            let activeDays84 = 0;
            let busiestDay = null;
            for (const d of uploadHeatmap) {
                if (d.count > 0) activeDays84++;
                if (!busiestDay || d.count > busiestDay.count || (d.count === busiestDay.count && d.bytes > busiestDay.bytes)) {
                    busiestDay = d;
                }
            }
            if (busiestDay && busiestDay.count === 0) busiestDay = null;

            // Current upload streak (counting back from today; allow starting from yesterday if today has 0)
            let currentStreakDays = 0;
            let streakIdx = uploadHeatmap.length - 1;
            if (streakIdx >= 0 && uploadHeatmap[streakIdx].count === 0) {
                streakIdx -= 1;
            }
            while (streakIdx >= 0 && uploadHeatmap[streakIdx].count > 0) {
                currentStreakDays++;
                streakIdx--;
            }

            // Peak upload hour & busiest weekday
            let peakHourIdx = -1;
            let peakHourCount = 0;
            for (let h = 0; h < 24; h++) {
                if (hourCounts[h] > peakHourCount) {
                    peakHourCount = hourCounts[h];
                    peakHourIdx = h;
                }
            }
            const peakHourLabel = peakHourIdx >= 0
                ? `${peakHourIdx % 12 === 0 ? 12 : peakHourIdx % 12} ${peakHourIdx < 12 ? "AM" : "PM"}`
                : "—";
            const busiestWeekday = weekdayDistribution.reduce(
                (best, cur) => (cur.count > best.count ? cur : best),
                weekdayDistribution[0]
            );

            // 4. Duplicate detector (same lowercase name + exact byte size)
            const dupMap = new Map();
            for (const f of activeFiles) {
                const sz = Number(f.size) || 0;
                if (sz <= 0) continue;
                const key = `${String(f.name || "").trim().toLowerCase()}::${sz}`;
                if (!dupMap.has(key)) {
                    dupMap.set(key, { name: f.name, size: sz, count: 0, sample: f });
                }
                dupMap.get(key).count += 1;
            }
            const duplicateGroups = Array.from(dupMap.values())
                .filter(g => g.count > 1)
                .map(g => ({
                    name: g.name,
                    size: g.size,
                    count: g.count,
                    reclaimableBytes: g.size * (g.count - 1),
                    sampleId: g.sample._id,
                    parentFolderId: g.sample.parentFolderId || null,
                    mimetype: g.sample.mimetype || ""
                }))
                .sort((a, b) => b.reclaimableBytes - a.reclaimableBytes);
            const duplicateSummary = {
                groupCount: duplicateGroups.length,
                extraFilesCount: duplicateGroups.reduce((sum, g) => sum + (g.count - 1), 0),
                reclaimableBytes: duplicateGroups.reduce((sum, g) => sum + g.reclaimableBytes, 0),
                groups: duplicateGroups.slice(0, 4)
            };

            // 5. Drive organization & health
            const rootFilesCount = activeFiles.filter(f => !f.parentFolderId).length;
            const organizedFilesCount = activeFiles.length - rootFilesCount;
            const organizedPercent = activeFiles.length > 0
                ? Number(((organizedFilesCount / activeFiles.length) * 100).toFixed(1))
                : 100;
            const nonEmptyFolderIds = new Set();
            for (const f of activeFiles) {
                if (f.parentFolderId) nonEmptyFolderIds.add(f.parentFolderId.toString());
            }
            for (const folder of activeFolders) {
                if (folder.parentFolderId) nonEmptyFolderIds.add(folder.parentFolderId.toString());
            }
            const emptyFoldersCount = activeFolders.filter(folder => !nonEmptyFolderIds.has(folder._id.toString())).length;
            const favouritedFilesCount = starredFiles.length;
            const favouritedPercent = activeFiles.length > 0
                ? Number(((favouritedFilesCount / activeFiles.length) * 100).toFixed(1))
                : 0;
            const binSharePercent = (usedBytes + binBytes) > 0
                ? Number(((binBytes / (usedBytes + binBytes)) * 100).toFixed(1))
                : 0;
            const sharePermissions = {
                canDownload: sharedByMe.filter(s => s.canDownload !== false).length,
                canUpload: sharedByMe.filter(s => s.canUpload === true).length,
                viewOnly: sharedByMe.filter(s => s.canDownload === false && s.canUpload !== true).length
            };
            const driveHealth = {
                rootFilesCount,
                organizedFilesCount,
                organizedPercent,
                emptyFoldersCount,
                favouritedPercent,
                binSharePercent,
                oldestFileDate: oldestFileTs ? new Date(oldestFileTs).toISOString() : null,
                newestFileDate: newestFileTs ? new Date(newestFileTs).toISOString() : null,
                sharePermissions
            };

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
                    sizeDistribution: sizeBuckets,
                    fileAgeBreakdown: ageBuckets,
                    uploadHeatmap,
                    activityInsights: {
                        activeDays84,
                        currentStreakDays,
                        busiestDay,
                        peakHourLabel,
                        busiestWeekday: busiestWeekday?.count > 0 ? busiestWeekday : null
                    },
                    weekdayDistribution,
                    duplicateSummary,
                    driveHealth,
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
