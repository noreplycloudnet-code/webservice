import dotenv from 'dotenv';
import express from 'express';
import http from 'http';
import cors from 'cors';
import fileUpload from 'express-fileupload';
import router from './Route.js';
import { Config } from './config/Init.js';

dotenv.config();

const app = express();
const server = http.createServer(app);
const port = Config.port;

const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:3003',
    'http://192.168.1.4:3000',
    'http://192.168.1.4:3001',
    'http://192.168.1.4:3002',
    'http://192.168.1.4:3003',
];

app.use(cors({
    origin: function (origin, callback) {
        if (!origin || allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/.test(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
    exposedHeaders: ['token', 'uid', 'unqkey', 'issuer', 'code']
}));


import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import os from 'os';

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(fileUpload({
    useTempFiles: true,
    tempFileDir: path.join(__dirname, '../tmp')
}));
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

app.use('/', router);

server.listen(port, '0.0.0.0', () => {
    console.log(`Node app is running on port ${port}`);
});

export { server };
