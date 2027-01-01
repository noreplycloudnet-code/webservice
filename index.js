import 'dotenv/config';
import express from 'express';
import http from 'http';
import cors from 'cors';
import fileUpload from 'express-fileupload';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import router from './Route.js';
import { Config } from './config/Init.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || Config.port || 5000;

const envOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:3003',
    "https://cloud-net.noreply-cloud-net.workers.dev",
    'https://manage.dashboard-cloud-net.workers.dev',
    'http://192.168.1.4:3000',
    'http://192.168.1.4:3001',
    'http://192.168.1.4:3002',
    'http://192.168.1.4:3003',
    Config.manage_moonlightcafe,
    Config.moonlightcafe,
    ...envOrigins,
].filter(Boolean);

app.use(cors({
    origin: function (origin, callback) {
        if (!origin || allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
    exposedHeaders: ['token', 'uid', 'unqkey', 'issuer', 'code'],
    maxAge: 86400 // Cache CORS preflight OPTIONS for 24h instead of Chrome's 5s default
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(fileUpload({
    useTempFiles: true,
    tempFileDir: path.join(os.tmpdir(), 'cloudnet-tmp')
}));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.use('/', router);

// Keep TCP/TLS connections alive longer than chunk durations to avoid reconnect overhead
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(port, '0.0.0.0', () => {
    console.log(`Node app is running on port ${port}`);
});

export { server };
