// Headless Node.js backend server for MarkDD Editor (Tauri 2.0 Mode)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { toFsPath, isSafeFilesystemPath, isReadOnlyError } = require('../common/path-utils');
const SESSION_TOKEN = process.env.MARKDD_BACKEND_TOKEN || crypto.randomBytes(32).toString('hex');


let startupFilePath = null;
function parseCliStartupFile(argv) {
    if (!argv || argv.length <= 1) return null;
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i];
        if (arg && !arg.startsWith('--') && !arg.endsWith('.exe') && !arg.endsWith('main-tauri.js')) {
            try {
                const cleanArg = arg.trim().replace(/^["']|["']$/g, '');
                const normalized = path.normalize(cleanArg);
                const fsNorm = toFsPath(normalized); if (fs.existsSync(fsNorm) && fs.statSync(fsNorm).isFile()) {
                    return normalized;
                }
            } catch (err) {
                console.warn('[Main-Tauri] Error checking CLI argument:', err);
            }
        }
    }
    return null;
}
startupFilePath = parseCliStartupFile(process.argv);
if (startupFilePath) {
    console.log('[Main-Tauri] Detected CLI startup file:', startupFilePath);
}

const url = require('url');
const { BookEngine } = require('../common/book-engine');
const { getVersion } = require('../version');

const bookEngine = new BookEngine(console);
let activeBookServe = null;

let cvPreviewWindowOpen = false;
let presentationWindowOpen = false;
// Version counters for SSE-based live reload of preview windows
let cvPreviewVersion = 0;
let presentationPreviewVersion = 0;
// SSE client lists for live-reload push
const cvSseClients = new Set();
const presentationSseClients = new Set();

function findSystemBrowser() {
    const paths = process.platform === 'win32' ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ] : process.platform === 'darwin' ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ] : [
        '/usr/bin/google-chrome',
        '/usr/bin/chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
    ];
    for (const p of paths) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

// Parent process self-termination checker
setInterval(() => {
    try {
        process.kill(process.ppid, 0);
    } catch (e) {
        console.log('[Headless Backend] Parent process has exited. Shutting down.');
        process.exit(0);
    }
}, 1000);

// Determine app data and package paths
const packagePath = path.join(__dirname, '../../package.json');
let packageData = {};
try {
    packageData = JSON.parse(fs.readFileSync(packagePath, 'utf-8'));
} catch (e) {
    // Fallback: version must always match package.json — update both together
    packageData = { name: "MarkDD Editor", version: "2.5.1", description: "A fully-featured Markdown editor", author: "MarkDD Team" };
}

const PORT = 3001;

// Simple custom percent-decoder
function percentDecode(s) {
    if (!s || typeof s !== 'string') return '';
    if (s.includes('\0') || s.includes('%00')) return '';
    let result = '';
    try {
        result = decodeURIComponent(s);
    } catch (e) {
        result = s;
    }
    if (result.includes('\0')) return '';
    return result;
}

function getActivePort() {
  const addr = (typeof server !== 'undefined' && server && typeof server.address === 'function') ? server.address() : null;
  return (addr && typeof addr === 'object' && addr.port) ? addr.port : PORT;
}

function isSafeUserPath(targetPath) {
  return isSafeFilesystemPath(targetPath, [path.join(__dirname, '..', '..')]);
}

function isAuthorizedRequest(req, parsedUrl) {
    const hdrToken = req.headers['x-markdd-token'];
    const qryToken = parsedUrl.searchParams.get('token');
    return hdrToken === SESSION_TOKEN || qryToken === SESSION_TOKEN;
}

const server = http.createServer(async (req, res) => {
    // Restrict CORS strictly to trusted Tauri / loopback origins (reject null and wildcards)
    const reqOrigin = req.headers.origin;
    const isAllowedOrigin = !reqOrigin ||
        reqOrigin.startsWith('tauri://') ||
        reqOrigin.startsWith('asset://') ||
        /^https?:\/\/tauri\.localhost(?::\d+)?$/i.test(reqOrigin) ||
        /^https?:\/\/localhost(?::\d+)?$/i.test(reqOrigin) ||
        /^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(reqOrigin);

    if (reqOrigin && isAllowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', reqOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-MarkDD-Token');

    if (req.method === 'OPTIONS') {
        res.statusCode = isAllowedOrigin ? 200 : 403;
        res.end();
        return;
    }

    if (!isAllowedOrigin) {
        console.warn('[Main-Tauri] Blocked untrusted cross-origin request from:', reqOrigin);
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain');
        res.end('Forbidden: Cross-origin access denied');
        return;
    }

    const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = parsedUrl.pathname;

    // 0a. Health check endpoint (unauthenticated loopback liveness + port/token handshake)
    if (pathname === '/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, status: 'ok', port: getActivePort(), token: SESSION_TOKEN }));
        return;
    }

    // Enforce per-session token on ALL other endpoints
    if (!isAuthorizedRequest(req, parsedUrl)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid session token' }));
        return;
    }

    // 0b. Single-instance push endpoint (handles double-clicking files when app is already running)
    if (pathname === '/open-file-instance') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                if (data && data.filePath) {
                    startupFilePath = data.filePath;
                    console.log('[Main-Tauri] Single-instance file open request:', startupFilePath);
                }
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ ok: true }));
            } catch (e) {
                res.statusCode = 400;
                res.end(e.message);
            }
        });
        return;
    }

    // 0c. Local offline vendor assets endpoint (for Tauri preview windows & Puppeteer PDF exports)
    if (pathname.startsWith('/vendor/')) {
        const vendorRoot = path.resolve(__dirname, '..', 'renderer', 'vendor');
        const relVendor = pathname.slice('/vendor/'.length).replace(/^\/+/, '');
        const resolvedVendor = path.resolve(vendorRoot, relVendor);
        if (!resolvedVendor.startsWith(vendorRoot + path.sep) && resolvedVendor !== vendorRoot) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
        }
        try {
            const data = fs.readFileSync(resolvedVendor);
            const ext = path.extname(resolvedVendor).toLowerCase();
            const mimes = {
                '.js': 'application/javascript; charset=utf-8',
                '.css': 'text/css; charset=utf-8',
                '.woff2': 'font/woff2',
                '.woff': 'font/woff',
                '.ttf': 'font/ttf',
                '.svg': 'image/svg+xml',
                '.png': 'image/png',
                '.json': 'application/json; charset=utf-8'
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', mimes[ext] || 'application/octet-stream');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.end(data);
        } catch (err) {
            res.statusCode = 404;
            res.end('Vendor asset not found');
        }
        return;
    }

    // 0d. SSE endpoints for live preview reload
    if (pathname === '/preview-events/cv') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': (reqOrigin && isAllowedOrigin ? reqOrigin : 'http://127.0.0.1')
        });
        res.write(`data: ${cvPreviewVersion}\n\n`);
        cvSseClients.add(res);
        req.on('close', () => cvSseClients.delete(res));
        return;
    }
    if (pathname === '/preview-events/presentation') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': (reqOrigin && isAllowedOrigin ? reqOrigin : 'http://127.0.0.1')
        });
        res.write(`data: ${presentationPreviewVersion}\n\n`);
        presentationSseClients.add(res);
        req.on('close', () => presentationSseClients.delete(res));
        return;
    }
    // 0e. Preview version polling endpoints (fallback for non-SSE)
    if (pathname === '/preview-version/cv') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version: cvPreviewVersion }));
        return;
    }
    if (pathname === '/preview-version/presentation') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version: presentationPreviewVersion }));
        return;
    }

    // 1. Direct synchronous file system endpoints (accessed by bridge.js fsMock)
    if (pathname.startsWith('/fs/')) {
        const rawQ = parsedUrl.searchParams.get('path') || '';
        const queryPath = rawQ.includes('\0') ? '' : rawQ;
        if (queryPath && !isSafeUserPath(queryPath)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Forbidden: Unsafe path' }));
            return;
        }
        
        if (pathname === '/fs/exists') {
            const exists = fs.existsSync(toFsPath(queryPath));
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ exists }));
            return;
        }

        if (pathname === '/fs/read') {
            try {
                const data = fs.readFileSync(toFsPath(queryPath));
                res.statusCode = 200;
                let mime = 'application/octet-stream';
                const lowerPath = queryPath.toLowerCase();
                if (lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) {
                    mime = 'text/html; charset=utf-8';
                } else if (lowerPath.endsWith('.css')) {
                    mime = 'text/css; charset=utf-8';
                } else if (lowerPath.endsWith('.js')) {
                    mime = 'application/javascript; charset=utf-8';
                } else if (lowerPath.endsWith('.png')) {
                    mime = 'image/png';
                } else if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) {
                    mime = 'image/jpeg';
                } else if (lowerPath.endsWith('.gif')) {
                    mime = 'image/gif';
                } else if (lowerPath.endsWith('.svg')) {
                    mime = 'image/svg+xml';
                } else if (lowerPath.endsWith('.webp')) {
                    mime = 'image/webp';
                } else if (lowerPath.endsWith('.ico')) {
                    mime = 'image/x-icon';
                } else if (lowerPath.endsWith('.bmp')) {
                    mime = 'image/bmp';
                }
                res.setHeader('Content-Type', mime);
                res.end(data);
            } catch (err) {
                res.statusCode = 404;
                res.end(err.message);
            }
            return;
        }

        if (pathname === '/fs/write') {
            let body = [];
            req.on('data', (chunk) => body.push(chunk));
            req.on('end', () => {
                try {
                    const data = Buffer.concat(body);
                    fs.writeFileSync(toFsPath(queryPath), data);
                    res.statusCode = 200;
                    res.end('ok');
                } catch (err) {
                    res.statusCode = 500;
                    res.end(err.message);
                }
            });
            return;
        }

        if (pathname === '/fs/readdir') {
            try {
                const files = fs.readdirSync(toFsPath(queryPath));
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(files));
            } catch (err) {
                res.statusCode = 500;
                res.end(err.message);
            }
            return;
        }

        if (pathname === '/fs/mkdir') {
            const recursive = parsedUrl.searchParams.get('recursive') === 'true';
            try {
                fs.mkdirSync(toFsPath(queryPath), { recursive });
                res.statusCode = 200;
                res.end('ok');
            } catch (err) {
                if (err.code === 'EEXIST') {
                    res.statusCode = 409;
                    res.end('already exists');
                } else {
                    res.statusCode = 500;
                    res.end(err.message);
                }
            }
            return;
        }

        if (pathname === '/fs/stat') {
            try {
                const stat = fs.statSync(toFsPath(queryPath));
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                    isFile: stat.isFile(),
                    isDirectory: stat.isDirectory(),
                    size: stat.size,
                    mtime: stat.mtime ? stat.mtime.toISOString() : null
                }));
            } catch (err) {
                res.statusCode = 404;
                res.end(err.message);
            }
            return;
        }

        if (pathname === '/fs/unlink') {
            try {
                fs.unlinkSync(toFsPath(queryPath));
                res.statusCode = 200;
                res.end('ok');
            } catch (err) {
                res.statusCode = 500;
                res.end(err.message);
            }
            return;
        }

        // Serve a local image/file by absolute path with correct MIME type
        if (pathname === '/fs/serve-image') {
            try {
                if (!queryPath) { res.statusCode = 400; res.end('Missing path'); return; }
                const ext = path.extname(queryPath).toLowerCase();
                const mimes = {
                    '.png':  'image/png',
                    '.jpg':  'image/jpeg',
                    '.jpeg': 'image/jpeg',
                    '.gif':  'image/gif',
                    '.webp': 'image/webp',
                    '.svg':  'image/svg+xml',
                    '.bmp':  'image/bmp',
                    '.ico':  'image/x-icon',
                    '.tiff': 'image/tiff',
                    '.tif':  'image/tiff'
                };
                const mime = mimes[ext] || 'application/octet-stream';
                const data = fs.readFileSync(toFsPath(queryPath));
                res.statusCode = 200;
                res.setHeader('Content-Type', mime);
                res.setHeader('Cache-Control', 'public, max-age=3600');
                res.end(data);
            } catch (err) {
                res.statusCode = 404;
                res.end(`Image not found: ${err.message}`);
            }
            return;
        }
    }

    // 2. Headless IPC channels (/ipc/:channel)
    if (pathname.startsWith('/ipc/')) {
        const channel = pathname.substring(5);
        let body = '';
        req.on('data', (chunk) => body += chunk);
        req.on('end', async () => {
            let payload = {};
            if (body) {
                try {
                    payload = JSON.parse(body);
                } catch (e) {}
            }

            try {
                const result = await handleIpc(channel, payload);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(result));
            } catch (err) {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ success: false, error: err.message }));
            }
        });
        return;
    }

    // 3. Static server for Book mode live previews (if serving)
    if (activeBookServe) {
        const serveRoot = path.resolve(activeBookServe);
        const relBook = ((pathname === '/' || pathname === '') ? 'index.html' : pathname).replace(/^\/+/, '');
        const targetPath = path.resolve(serveRoot, relBook);
        const inRoot = targetPath === serveRoot || targetPath.startsWith(serveRoot + path.sep);
        if (inRoot && fs.existsSync(toFsPath(targetPath)) && fs.statSync(toFsPath(targetPath)).isFile()) {
            const ext = path.extname(targetPath).toLowerCase();
            const mimes = {
                '.html': 'text/html; charset=utf-8',
                '.css': 'text/css; charset=utf-8',
                '.js': 'application/javascript; charset=utf-8',
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.gif': 'image/gif',
                '.svg': 'image/svg+xml',
                '.json': 'application/json; charset=utf-8'
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', mimes[ext] || 'application/octet-stream');
            res.end(fs.readFileSync(targetPath));
            return;
        }
    }

    res.statusCode = 404;
    res.end('Not Found');
});

// Helper to resolve User Data Directory path
function getUserDataPath() {
    const userDataPath = path.join(process.env.APPDATA || (process.platform === 'darwin' ? `${process.env.HOME}/Library/Application Support` : `${process.env.HOME}/.config`), 'markdd-editor');
    if (!fs.existsSync(userDataPath)) {
        fs.mkdirSync(userDataPath, { recursive: true });
    }
    return userDataPath;
}

/**
 * Inject a tiny SSE auto-reload script into preview HTML so the preview
 * window reconnects to the server and reloads whenever new content is pushed.
 * @param {string} html  Full HTML document string
 * @param {'cv'|'presentation'} type
 * @returns {string} HTML with the reload script injected before </body>
 */
function injectLiveReloadScript(html, type) {
    const activePort = getActivePort(); const tok = encodeURIComponent(SESSION_TOKEN); const sseUrl = `http://127.0.0.1:${activePort}/preview-events/${type}?token=${tok}`;
    const script = `\n<script>
(function() {
  'use strict';
  var initialVersion = null;
  function connect() {
    try {
      var es = new EventSource('${sseUrl}');
      es.onmessage = function(e) {
        var v = parseInt(e.data, 10);
        if (initialVersion === null) { initialVersion = v; return; }
        if (v !== initialVersion) { window.location.reload(); }
      };
      es.onerror = function() {
        es.close();
        setTimeout(connect, 2000);
      };
    } catch(err) {
      // SSE not supported — fall back to polling
      setInterval(function() {
        fetch('http://127.0.0.1:${activePort}/preview-version/${type}?token=${tok}')
          .then(function(r){ return r.json(); })
          .then(function(d) {
            if (initialVersion === null) { initialVersion = d.version; return; }
            if (d.version !== initialVersion) { window.location.reload(); }
          }).catch(function(){});
      }, 1500);
    }
  }
  connect();
})();
</script>`;
    if (html && html.includes('</body>')) {
        return html.replace('</body>', script + '\n</body>');
    }
    return html + script;
}


// IPC Request Router & Handler mapping
async function handleIpc(channel, payload) {
    console.log(`[Headless IPC] Handler: ${channel}`);

    switch (channel) {
        // Book engine channels
        case 'book-init-project':
            const info = await bookEngine.initProject(payload.targetDir, payload.config || {});
            return { success: true, data: info };

        case 'book-create-temp-example':
            const tempDir = await bookEngine.createTempExample(payload.type, payload.config, payload.chapters, payload.structure);
            return { success: true, tempDir };

        case 'book-build':
            const buildRes = await bookEngine.build(payload.rootDir, payload.options || {});
            return { success: true, outputDir: buildRes.outputDir };

        case 'book-export-pdf':
            await bookEngine.exportPdf(payload.rootDir, payload.outputPath, payload.options || {});
            return { success: true, filePath: payload.outputPath };

        case 'book-load-structure':
            try {
                const config = await bookEngine.loadConfig(payload.rootDir);
                const summary = await bookEngine.loadSummary(payload.rootDir, config);
                return {
                    success: true,
                    data: {
                        config,
                        structure: summary.tree,
                        summaryText: summary.raw,
                        rootDir: payload.rootDir
                    }
                };
            } catch (error) {
                return { success: false, error: error.message };
            }

        case 'book-add-chapter':
            const addRes = await bookEngine.addChapter(payload.rootDir, payload.title, payload.type);
            return addRes;

        case 'book-remove-chapter':
            const remRes = await bookEngine.removeChapter(payload.rootDir, payload.chapterFile);
            return remRes;

        case 'book-reorder-chapters':
            const reoRes = await bookEngine.reorderChapters(payload.rootDir, payload.chapters);
            return reoRes;

        case 'book-add-appendix':
            const addApp = await bookEngine.addAppendix(payload.rootDir, payload.title);
            return addApp;

        case 'book-remove-appendix':
            const remApp = await bookEngine.removeAppendix(payload.rootDir, payload.appendixFile);
            return remApp;

        case 'book-get-structure':
            const getStr = await bookEngine.getStructure(payload.rootDir);
            return getStr;

        case 'book-search':
            const searchRes = await bookEngine.search(payload.rootDir, payload.query);
            return searchRes;

        case 'book-serve': {
            try {
                const serveOptions = {
                    watch: payload.watch,
                    // Let BookEngine pick its default port (4500+) to avoid colliding with IPC server PORT
                    ...(payload.options || {})
                };
                const result = await bookEngine.serve(payload.rootDir, serveOptions);
                activeBookServe = result.outputDir;
                return { success: true, port: result.port };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }

        case 'book-stop-server':
            try {
                await bookEngine.stopServer();
                activeBookServe = null;
                return { success: true };
            } catch (err) {
                return { success: false, error: err.message };
            }

        // File system operations
        case 'read-file': {
            try {
                let targetPath = null;
                if (typeof payload === 'string') {
                    targetPath = payload;
                } else if (payload && typeof payload === 'object') {
                    targetPath = payload.filePath || payload.path || payload.file;
                }
                if (!targetPath) {
                    return { success: false, error: 'No file path provided to read-file' };
                }
                const normalized = path.normalize(targetPath);
                if (!isSafeUserPath(normalized)) {
                    return { success: false, error: 'Access denied: restricted system or credential path' };
                }
                const fsPath = toFsPath(normalized);
                if (!fs.existsSync(fsPath)) {
                    return { success: false, error: `File not found: ${normalized}`, code: 'ENOENT' };
                }
                const content = fs.readFileSync(fsPath, 'utf-8');
                return { success: true, content, filePath: normalized };
            } catch (err) {
                return { success: false, error: err.message, code: err.code };
            }
        }

        case 'save-diagram-file': {
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            if (payload.format === 'png' && (!payload.content || payload.content.length === 0) && payload.svgContent) {
                let browser = null;
                try {
                    const puppeteer = require('puppeteer');
                    const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
                    const sysBrowser = findSystemBrowser();
                    if (sysBrowser) launchOpts.executablePath = sysBrowser;
                    browser = await puppeteer.launch(launchOpts);
                    const page = await browser.newPage();
                    const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#ffffff;">${payload.svgContent}</body></html>`;
                    await page.setContent(html, { waitUntil: 'load' });
                    const el = await page.waitForSelector('svg', { timeout: 5000 });
                    const buf = await el.screenshot({ type: 'png' });
                    fs.writeFileSync(toFsPath(payload.filePath), buf);
                    return { success: true, filePath: payload.filePath };
                } catch (pErr) {
                    console.error('[Tauri Backend] save-diagram-file rasterization error:', pErr);
                } finally {
                    if (browser) { try { await browser.close(); } catch (_) {} }
                }
            }
            if (payload.encoding === 'base64') {
                fs.writeFileSync(toFsPath(payload.filePath), Buffer.from(payload.content, 'base64'));
            } else {
                fs.writeFileSync(toFsPath(payload.filePath), payload.content, 'utf-8');
            }
            return { success: true, filePath: payload.filePath };
        }
        case 'save-file': {
            try {
                if (!payload.filePath || !isSafeUserPath(payload.filePath)) {
                    return { success: false, error: 'Access denied: restricted or missing path' };
                }
                const target = toFsPath(payload.filePath);
                if (payload.encoding === 'base64') {
                    fs.writeFileSync(target, Buffer.from(payload.content, 'base64'));
                } else {
                    fs.writeFileSync(target, payload.content, 'utf-8');
                }
                return { success: true, filePath: payload.filePath };
            } catch (err) {
                return { success: false, error: err.message, code: err.code, readOnly: isReadOnlyError(err) };
            }
        }

        case 'export-html':
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            fs.writeFileSync(toFsPath(payload.filePath), payload.html, 'utf-8');
            return { success: true, filePath: payload.filePath };

        // CV operations
        case 'preview-cv': {
            const tempCvPath = path.join(getUserDataPath(), 'temp-cv-preview.html');
            // Inject auto-reload script before writing
            const cvHtmlWithReload = injectLiveReloadScript(payload.html, 'cv');
            fs.writeFileSync(tempCvPath, cvHtmlWithReload, 'utf-8');
            cvPreviewWindowOpen = true;
            // Bump version and notify all SSE clients
            cvPreviewVersion++;
            for (const client of cvSseClients) {
                try { client.write(`data: ${cvPreviewVersion}\n\n`); } catch (_) { cvSseClients.delete(client); }
            }
            return { success: true, filePath: tempCvPath };
        }

        case 'is-cv-preview-open':
            return cvPreviewWindowOpen;

        case 'save-cv-html':
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            fs.writeFileSync(toFsPath(payload.filePath), payload.html, 'utf-8');
            return { success: true, filePath: payload.filePath };

        case 'export-cv-pdf': {
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            const puppeteerCv = require('puppeteer');
            const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
            const sysBrowser = findSystemBrowser();
            if (sysBrowser) launchOpts.executablePath = sysBrowser;
            let browserCv = null;
            try {
                browserCv = await puppeteerCv.launch(launchOpts);
                const pageCv = await browserCv.newPage();
                await pageCv.setContent(payload.html, { waitUntil: ['load', 'domcontentloaded'], timeout: 60000 });
                await pageCv.evaluate(() => document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {});
                const pdfCvBuffer = await pageCv.pdf({
                    format: 'A4',
                    printBackground: true,
                    preferCSSPageSize: true,
                    margin: { top: 0, right: 0, bottom: 0, left: 0 }
                });
                fs.writeFileSync(toFsPath(payload.filePath), pdfCvBuffer);
                return { success: true, filePath: payload.filePath };
            } finally {
                if (browserCv) { try { await browserCv.close(); } catch (_) {} }
            }
        }

        // Presentation operations
        case 'preview-presentation': {
            const tempPresPath = path.join(getUserDataPath(), 'temp-presentation-preview.html');
            // Inject auto-reload script before writing
            const presHtmlWithReload = injectLiveReloadScript(payload.html, 'presentation');
            fs.writeFileSync(tempPresPath, presHtmlWithReload, 'utf-8');
            presentationWindowOpen = true;
            // Bump version and notify all SSE clients
            presentationPreviewVersion++;
            for (const client of presentationSseClients) {
                try { client.write(`data: ${presentationPreviewVersion}\n\n`); } catch (_) { presentationSseClients.delete(client); }
            }
            return { success: true, filePath: tempPresPath };
        }

        case 'is-presentation-preview-open':
            return presentationWindowOpen;

        case 'save-presentation-html':
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            fs.writeFileSync(toFsPath(payload.filePath), payload.html, 'utf-8');
            return { success: true, filePath: payload.filePath };

        case 'export-presentation-pdf': {
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            const puppeteerPres = require('puppeteer');
            const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
            const sysBrowser = findSystemBrowser();
            if (sysBrowser) launchOpts.executablePath = sysBrowser;
            let browserPres = null;
            try {
                browserPres = await puppeteerPres.launch(launchOpts);
                const pagePres = await browserPres.newPage();
                const pdfHtml = payload.html.replace(/<body([^>]*)>/i, (match, attrs) => {
                    if (/class=/i.test(attrs)) {
                        return `<body${attrs.replace(/class=("|')(.*?)\1/i, (original, quote, classes) => `class=${quote}${classes} print-layout pdf-export${quote}`)}>`;
                    }
                    return `<body${attrs} class="print-layout pdf-export">`;
                });
                await pagePres.setViewport({ width: 1920, height: 1080 });
                await pagePres.setContent(pdfHtml, { waitUntil: ['load', 'domcontentloaded'], timeout: 60000 });
                await pagePres.evaluate(() => new Promise((resolve) => {
                    if (window.presentationRenderStatus === 'complete' || document.body.classList.contains('rendering-complete')) { resolve(true); return; }
                    window.addEventListener('presentation-render-complete', () => resolve(true), { once: true });
                    setTimeout(() => resolve(false), 15000);
                }));
                await new Promise(resolve => setTimeout(resolve, 300));
                await pagePres.evaluate(() => { if (typeof window.enablePresentationPrintLayout === 'function') window.enablePresentationPrintLayout(); });
                const pdfPresBuffer = await pagePres.pdf({
                    printBackground: true,
                    landscape: true,
                    preferCSSPageSize: true,
                    margin: { top: 0, right: 0, bottom: 0, left: 0 }
                });
                fs.writeFileSync(toFsPath(payload.filePath), pdfPresBuffer);
                return { success: true, filePath: payload.filePath };
            } finally {
                if (browserPres) { try { await browserPres.close(); } catch (_) {} }
            }
        }

        case 'export-presentation-pptx': {
            try {
                const PPTXExporter = require('../renderer/js/pptx-exporter.js');
                await PPTXExporter.exportCurrent(payload.markdown, payload.filePath, payload.currentFileDir, payload.renderedSlides);
                return { success: true, filePath: payload.filePath };
            } catch (err) {
                console.error('[Headless IPC] export-presentation-pptx error:', err);
                return { success: false, error: err.message };
            }
        }

        case 'associate-file-extensions': {
            return { success: true, note: 'File associations are managed by the NSIS installer.' };
        }

        // TikZJax Server-side Compilation (shared helper for Electron parity)
        case 'render-tikz-server-side': {
            const { renderTikzServerSide } = require(path.join(__dirname, '..', 'common', 'tikz-helper'));
            const appRoot = path.join(__dirname, '..', '..');
            return await renderTikzServerSide(appRoot, {
                tikzCode: payload.tikzCode,
                isCircuit: !!payload.isCircuit
            });
        }

        case 'render-thesis-title-page': {
            const { BookEngine } = require(path.join(__dirname, '..', 'common', 'book-engine.js'));
            const engine = new BookEngine();
            return { success: true, html: engine.renderThesisTitlePage(payload || {}) };
        }

        // General PDF Generation via Puppeteer
        case 'export-pdf': {
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            const puppeteer = require('puppeteer');
            const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
            const sysBrowser = findSystemBrowser();
            if (sysBrowser) launchOpts.executablePath = sysBrowser;
            let browser = null;
            try {
                browser = await puppeteer.launch(launchOpts);
                const page = await browser.newPage();
                await page.setContent(payload.html, { waitUntil: ['load', 'domcontentloaded'], timeout: 60000 });
                await page.evaluate(() => document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {});
                const pdfBuffer = await page.pdf({
                    format: 'A4',
                    printBackground: true,
                    preferCSSPageSize: true
                });
                fs.writeFileSync(toFsPath(payload.filePath), pdfBuffer);
                return { success: true, filePath: payload.filePath };
            } finally {
                if (browser) { try { await browser.close(); } catch (_) {} }
            }
        }

        case 'export-mindmap-pdf': {
            if (!payload.filePath || !isSafeUserPath(payload.filePath)) return { success: false, error: 'Access denied: unsafe path' };
            const puppeteerMm = require('puppeteer');
            const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] };
            const sysBrowser = findSystemBrowser();
            if (sysBrowser) launchOpts.executablePath = sysBrowser;
            let browserMm = null;
            try {
                browserMm = await puppeteerMm.launch(launchOpts);
                const pageMm = await browserMm.newPage();
                const wrapperHtml = `<html><body style="margin:0;display:flex;justify-content:center;align-items:center;"><img src="${payload.imageData}" style="max-width:100%;max-height:100%;object-fit:contain;"/></body></html>`;
                await pageMm.setContent(wrapperHtml, { waitUntil: ['load', 'domcontentloaded'], timeout: 30000 });
                const pdfMm = await pageMm.pdf({ format: 'A4', printBackground: true, landscape: true });
                fs.writeFileSync(toFsPath(payload.filePath), pdfMm);
                return { success: true, filePath: payload.filePath };
            } finally {
                if (browserMm) { try { await browserMm.close(); } catch (_) {} }
            }
        }

        // Path & Directory utilities
        case 'get-cwd':
            return { success: true, cwd: process.cwd() };

        case 'get-app-path':
            return { success: true, path: path.join(__dirname, '../..') };

        case 'get-user-data-path':
            return { success: true, path: getUserDataPath() };

        case 'get-examples-path':
            const exPath = path.join(__dirname, '../../examples');
            return { success: true, path: exPath };

        case 'get-package-data':
            return { success: true, data: { name: 'MarkDD Editor', version: packageData.version || '2.5.1', tauriVersion: '2.11.3', description: packageData.description || 'A fully-featured Markdown editor', author: packageData.author || 'MarkDD Team' } };

        case 'read-license':
            const lic = fs.readFileSync(path.join(__dirname, '../../LICENSE'), 'utf-8');
            return { success: true, content: lic };

        case 'read-third-party-licenses':
            const tp = fs.readFileSync(path.join(__dirname, '../../THIRD-PARTY-LICENSES.md'), 'utf-8');
            return { success: true, content: tp };

        case 'open-external': {
            try {
                if (typeof payload !== 'string' || !payload.trim()) {
                    return { success: false, error: 'Invalid URL payload' };
                }
                const parsedUrl = new URL(payload.trim());
                if (!['http:', 'https:', 'mailto:'].includes(parsedUrl.protocol)) {
                    return { success: false, error: 'Protocol not allowed' };
                }
                // Check for NUL byte truncation (CVE-2026-105482) or fullwidth host bypass (CVE-2026-105483)
                if (parsedUrl.hostname.includes('\0') || /[\uFF01-\uFF5E]/.test(parsedUrl.hostname)) {
                    return { success: false, error: 'Malformed or dangerous hostname' };
                }
                const { spawn, execFile } = require('child_process');
                if (/[\r\n\0]/.test(parsedUrl.href)) {
                    return { success: false, error: 'Malformed URL characters' };
                }
                if (process.platform === 'win32') {
                    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', parsedUrl.href], {
                        windowsHide: true
                    });
                } else if (process.platform === 'darwin') {
                    execFile('open', [parsedUrl.href]);
                } else {
                    execFile('xdg-open', [parsedUrl.href]);
                }
                return { success: true };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }

        case 'get-startup-file': {
            const fileToReturn = startupFilePath;
            startupFilePath = null;
            return { success: true, filePath: fileToReturn };
        }

        case 'serve-local-image': {
            // Returns a data-URI for a local image so the renderer can embed it
            const imgPath = payload.filePath || payload.path || payload;
            if (!imgPath) return { success: false, error: 'No path provided' };
            if (!isSafeUserPath(imgPath)) return { success: false, error: 'Access denied: unsafe path' };
            try {
                const ext = path.extname(imgPath).toLowerCase();
                const mimes = {
                    '.png':  'image/png',
                    '.jpg':  'image/jpeg',
                    '.jpeg': 'image/jpeg',
                    '.gif':  'image/gif',
                    '.webp': 'image/webp',
                    '.svg':  'image/svg+xml',
                    '.bmp':  'image/bmp',
                };
                const mime = mimes[ext] || 'image/png';
                const data = fs.readFileSync(toFsPath(imgPath));
                const base64 = data.toString('base64');
                const dataUri = `data:${mime};base64,${base64}`;
                // Also provide the HTTP URL alternative
                const addr = server.address(); const activePort = (addr && typeof addr === 'object') ? addr.port : PORT;
                const httpUrl = `http://127.0.0.1:${activePort}/fs/serve-image?path=${encodeURIComponent(imgPath)}&token=${encodeURIComponent(SESSION_TOKEN)}`;
                return { success: true, dataUri, httpUrl, mime };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }

        case 'app-quit':
            process.exit(0);

        default:
            throw new Error(`Unsupported IPC channel: ${channel}`);
    }
}

function announceServerReady() {
    const addr = server.address();
    const actualPort = (addr && typeof addr === 'object') ? addr.port : PORT;
    console.log(`[Headless Backend] Listening on http://127.0.0.1:${actualPort}`);
    console.log(`MARKDD_SERVER_READY ${JSON.stringify({ port: actualPort, token: SESSION_TOKEN })}`);
}

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.warn(`[Headless Backend] Port ${PORT} is already in use; falling back to ephemeral port.`);
        server.listen(0, '127.0.0.1', announceServerReady);
    } else {
        console.error('[Headless Backend] Server error:', err);
    }
});

server.listen(PORT, '127.0.0.1', announceServerReady);
