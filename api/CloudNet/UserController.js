import { MainDB, Methods } from "../../config/Init.js";
import _CustomerDetails from "../../model/CustomerDetails/CustomerDetails.js";
import _TelegramSession from "../../model/TelegramSession.js";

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

class UserController {
    me = async (req, res, next) => {
        try {
            const userid = req.headers.uid;
            const ObjectId = Methods.getObjectId();

            // Get user details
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

            const userResp = await MainDB.getmenual(
                "tblcloud_customerdetails",
                new _CustomerDetails(),
                [{ $match: { _id: new ObjectId(userid) } }]
            );
            const user = userResp?.ResultData?.[0] || {};
            const isTelegramConnected = await checkTelegramConnection(userid);

            // Placeholder for Recent Files
            const recentFiles = [];

            // Placeholder for Storage Stats
            const storageStats = {
                totalFiles: 0,
                usedBytes: 0,
                totalBytes: 0 // Unlimited
            };

            req.ResponseBody = {
                status: 200,
                message: "Dashboard fetched successfully",
                data: {
                    telegramConnected: isTelegramConnected,
                    recentFiles,
                    storageStats
                }
            };
            next();
        } catch (error) {
            req.ResponseBody = { status: 500, message: "Failed to fetch dashboard", err: error };
            next();
        }
    };
}

export default new UserController();
