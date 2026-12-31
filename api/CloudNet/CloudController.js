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
}

export default new CloudController();
