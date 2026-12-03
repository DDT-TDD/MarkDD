const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const { toFsPath, isSafeFilesystemPath, isReadOnlyError } = require(path.join(root, 'src', 'common', 'path-utils.js'));

function httpRequest(port, method, urlPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers
        }, (res) => {
            let chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function run() {
    console.log('Running Temp/ZIP Long-Path, Security Auth, Tabs & Export Regression Tests...');

    // 1. Path safety & Windows long-path (>260 chars) + Temp/ZIP special chars
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mdd-zip-test-'));
    const deepSeg1 = 'Temp1_Archive #1 %20 Very Long Folder Name Segment Alpha Beta Gamma';
    const deepSeg2 = 'Nested_Subfolder_One_Two_Three_Four_Five_Six_Seven_Eight_Nine_Ten';
    const deepSeg3 = 'Another_Long_Directory_Level_For_Exceeding_Windows_MAX_PATH_260_Limit';
    const deepDir = path.join(tmpBase, deepSeg1, deepSeg2, deepSeg3);
    const deepFile = path.join(deepDir, 'Preview_Test_Document_With_Long_Name.md');
    assert.ok(deepFile.length > 260, `Expected test path > 260 chars, got ${deepFile.length}`);

    try {
        fs.mkdirSync(toFsPath(deepDir), { recursive: true });
        const expectedContent = '# Long Path & ZIP Temp Preview\n\nMath: $E = mc^2$ and `ok`.\n';
        fs.writeFileSync(toFsPath(deepFile), expectedContent, 'utf8');
        const readBack = fs.readFileSync(toFsPath(deepFile), 'utf8');
        assert.strictEqual(readBack, expectedContent, 'toFsPath must read/write Windows paths > 260 chars');

        // Path containment checks
        assert.strictEqual(isSafeFilesystemPath(deepFile), true, 'Temp/ZIP deep path must be allowed');
        assert.strictEqual(isSafeFilesystemPath('C:\\Windows\\Temp\\Temp1_foo.zip\\doc.md'), true, 'C:\\Windows\\Temp must be allowed');
        assert.strictEqual(isSafeFilesystemPath('C:\\Windows\\System32\\cmd.exe'), false, 'C:\\Windows\\System32 must be blocked');
        assert.strictEqual(isSafeFilesystemPath('C:\\Users\\demo\\.ssh\\id_rsa'), false, '.ssh must be blocked');
        assert.strictEqual(isSafeFilesystemPath('C:\\Program Files\\OtherApp\\secret.txt'), false, 'Program Files outside appRoot must be blocked');
        assert.strictEqual(isSafeFilesystemPath('C:\\Program Files\\MarkDD\\examples\\a.md', ['C:\\Program Files\\MarkDD']), true, 'App root under Program Files must be allowed');
        assert.strictEqual(isReadOnlyError({ code: 'EPERM', message: 'operation not permitted' }), true);
        console.log(`  [PASS] Long-path (${deepFile.length} chars), Temp/ZIP safety & containment verified`);

        // 2. Live Tauri Node backend: Auth enforcement, single-decode, long-path read, /vendor/, read-only save
        const roFile = path.join(tmpBase, 'readonly-from-zip.md');
        fs.writeFileSync(roFile, '# Read only', 'utf8');
        fs.chmodSync(roFile, 0o444);

        const token = 'test-session-token-' + Date.now();
        const child = spawn(process.execPath, [path.join(root, 'src', 'main', 'main-tauri.js')], {
            env: { ...process.env, MARKDD_BACKEND_TOKEN: token },
            stdio: ['ignore', 'pipe', 'pipe']
        });

        try {
            const ready = await new Promise((resolve, reject) => {
                let buf = '';
                const timer = setTimeout(() => reject(new Error('main-tauri.js startup timed out')), 10000);
                child.stdout.on('data', (d) => {
                    buf += d.toString('utf8');
                    const m = buf.match(/MARKDD_SERVER_READY (\{.*\})/);
                    if (m) {
                        clearTimeout(timer);
                        resolve(JSON.parse(m[1]));
                    }
                });
                child.on('exit', (code) => {
                    clearTimeout(timer);
                    reject(new Error(`main-tauri.js exited early with code ${code}`));
                });
            });

            assert.strictEqual(ready.token, token);
            const port = ready.port;

            // Unauthenticated /health succeeds
            const hRes = await httpRequest(port, 'GET', '/health');
            assert.strictEqual(hRes.status, 200);
            assert.strictEqual(JSON.parse(hRes.body).token, token);

            // Unauthenticated protected routes MUST return 401
            const u1 = await httpRequest(port, 'GET', `/fs/exists?path=${encodeURIComponent(deepFile)}`);
            assert.strictEqual(u1.status, 401, 'Unauthenticated /fs/exists must return 401');
            const u2 = await httpRequest(port, 'POST', '/open-file-instance', { 'Content-Type': 'application/json' }, JSON.stringify({ filePath: deepFile }));
            assert.strictEqual(u2.status, 401, 'Unauthenticated /open-file-instance must return 401');
            const u3 = await httpRequest(port, 'POST', '/ipc/read-file', { 'Content-Type': 'application/json' }, JSON.stringify({ filePath: deepFile }));
            assert.strictEqual(u3.status, 401, 'Unauthenticated /ipc/read-file must return 401');

            // Authenticated long-path + %20 + #1 read (no double decoding!)
            const r1 = await httpRequest(port, 'GET', `/fs/read?path=${encodeURIComponent(deepFile)}`, { 'X-MarkDD-Token': token });
            assert.strictEqual(r1.status, 200, `Expected 200 reading deep %20/#1 path, got ${r1.status}: ${r1.body}`);
            assert.strictEqual(r1.body, expectedContent);

            const r2 = await httpRequest(port, 'POST', '/ipc/read-file', {
                'Content-Type': 'application/json',
                'X-MarkDD-Token': token
            }, JSON.stringify({ filePath: deepFile }));
            assert.strictEqual(r2.status, 200);
            const r2Json = JSON.parse(r2.body);
            assert.strictEqual(r2Json.success, true);
            assert.strictEqual(r2Json.content, expectedContent);

            // Authenticated /vendor/ asset serving + traversal block
            const vOk = await httpRequest(port, 'GET', `/vendor/katex.min.css?token=${encodeURIComponent(token)}`);
            assert.strictEqual(vOk.status, 200);
            assert.ok(vOk.headers['content-type'].includes('text/css'));
            const vBad = await httpRequest(port, 'GET', `/vendor/..%2F..%2Fpackage.json?token=${encodeURIComponent(token)}`);
            assert.ok(vBad.status === 403 || vBad.status === 404, `Vendor traversal must be rejected, got ${vBad.status}`);

            // Sensitive system path blocked even when authenticated
            const sysRead = await httpRequest(port, 'POST', '/ipc/read-file', {
                'Content-Type': 'application/json',
                'X-MarkDD-Token': token
            }, JSON.stringify({ filePath: 'C:\\Windows\\System32\\drivers\\etc\\hosts' }));
            assert.strictEqual(JSON.parse(sysRead.body).success, false, 'System32 read must be blocked');

            // Read-only file save reports readOnly: true
            const roSave = await httpRequest(port, 'POST', '/ipc/save-file', {
                'Content-Type': 'application/json',
                'X-MarkDD-Token': token
            }, JSON.stringify({ filePath: roFile, content: '# Modified' }));
            const roJson = JSON.parse(roSave.body);
            assert.strictEqual(roJson.success, false);
            assert.strictEqual(roJson.readOnly, true, 'Read-only save failure must set readOnly: true');

            console.log('  [PASS] Tauri backend auth (401), single-decode long-path read, /vendor/, traversal block, and read-only save verified');
        } finally {
            child.kill();
            try { fs.chmodSync(roFile, 0o666); } catch (_) {}
        }

        // 3. Bridge image encoding, pathMock.resolve(..), TabManager positional/object args, Preview export cancel & displayMath
        const dom = new JSDOM('<!DOCTYPE html><html><body><div id="preview"></div><textarea id="editor"></textarea></body></html>', {
            url: 'file:///C:/Apps/MarkDD/resources/app.asar/src/renderer/index.html',
            runScripts: 'outside-only'
        });
        dom.window.electronAPI = { isElectron: true, fs: {}, path: {}, ipcRenderer: { invoke: async (ch) => ch === 'export-html' || ch === 'export-pdf' ? { success: false, canceled: true } : {} } };
        dom.window.eval(fs.readFileSync(path.join(root, 'src', 'renderer', 'js', 'bridge.js'), 'utf8'));
        dom.window.eval(fs.readFileSync(path.join(root, 'src', 'renderer', 'js', 'tabs.js'), 'utf8'));
        dom.window.eval(fs.readFileSync(path.join(root, 'src', 'renderer', 'js', 'preview.js'), 'utf8'));

        const bridge = dom.window.MarkDDBridge;
        const imgUrl = bridge.getImageUrl('C:\\Temp\\Temp1_Issue #42.zip\\img 1.png');
        assert.ok(imgUrl.includes('%2342.zip') && imgUrl.includes('img%201.png'), `getImageUrl must encode # and space: ${imgUrl}`);

        const vendorUrl = bridge.getVendorUrl('katex.min.css');
        assert.ok(vendorUrl.includes('/app.asar.unpacked/src/renderer/vendor/katex.min.css'), `Electron getVendorUrl must resolve unpacked vendor path: ${vendorUrl}`);

        const resolvedRel = bridge.resolveImageUrl('../images/pic #1.png', 'C:\\Temp\\Temp1_My.zip\\docs\\readme.md');
        assert.ok(resolvedRel.includes('/Temp1_My.zip/images/pic%20%231.png'), `resolveImageUrl must collapse .. and encode #: ${resolvedRel}`);

        const tm = new dom.window.TabManager();
        const t1 = tm.createTab('Untitled Presentation.md', '# Slide 1');
        assert.strictEqual(tm.tabs.get(t1).title, 'Untitled Presentation.md');
        assert.strictEqual(tm.tabs.get(t1).content, '# Slide 1');
        const t2 = tm.createTab({ title: 'CV.md', content: '---\ncv: true\n---' });
        assert.strictEqual(tm.tabs.get(t2).title, 'CV.md');
        assert.ok(tm.tabs.get(t2).content.includes('cv: true'));

        const preview = new dom.window.Preview(dom.window.document.getElementById('preview'), null);
        const exportedDoc = preview.createHTMLDocument('<p>Hi</p>', 'Test <Title>');
        assert.ok(exportedDoc.includes("displayMath: [['$$', '$$']"), 'Exported HTML must use $$ for MathJax displayMath, not single $');
        assert.ok(exportedDoc.includes('<title>Test &lt;Title&gt;</title>'), 'Exported HTML must escape <title>');
        const cancelHtml = await preview.exportAsHTML();
        assert.strictEqual(cancelHtml, null, 'Canceling exportAsHTML must return null, not raw HTML');
        const cancelPdf = await preview.exportAsPDF();
        assert.strictEqual(cancelPdf, null, 'Canceling exportAsPDF must return null, not throw or return raw HTML');

        dom.window.close();
        console.log('  [PASS] Bridge URL encoding/vendor resolution, TabManager createTab, and Preview export cancel/MathJax verified');
    } finally {
        try { fs.rmSync(toFsPath(tmpBase), { recursive: true, force: true }); } catch (_) {}
    }

    console.log('ALL TEMP/LONG-PATH, SECURITY & EXPORT REGRESSION TESTS PASSED!');
    process.exit(0);
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
