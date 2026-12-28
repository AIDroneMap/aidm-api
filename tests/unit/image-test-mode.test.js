// Each image starts in test mode and runs a task on the files it holds. The API
// runs from source in a folder made from the Dockerfile, so the test needs no
// Docker. The build of each image starts the executable itself in test mode.
const { test, expect, afterEach, setDefaultTimeout } = require('bun:test');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const WORKDIR = '/var/www/';

setDefaultTimeout(30000);

let dir, child;

afterEach(async () => {
    if (child) {
        child.kill('SIGKILL');
        await child.exited;
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = child = undefined;
});

// Puts in the folder what the last stage of the Dockerfile puts in /var/www
function layOut(dockerfile, app) {
    const text = fs.readFileSync(path.join(root, dockerfile), 'utf8');
    const lastStage = text.slice(text.lastIndexOf('\nFROM '));
    for (const [, from, to] of lastStage.matchAll(/^COPY ([^\s-]\S*) (\S+)$/gm)) {
        expect(to).toStartWith(WORKDIR);
        const target = path.join(app, to.slice(WORKDIR.length));
        fs.cpSync(path.join(root, from), to.endsWith('/') ? path.join(target, path.basename(from)) : target, { recursive: true });
    }
    lastStage.match(/\bmkdir -p (.+?) &&/)[1].split(' ').forEach(name => fs.mkdirSync(path.join(app, name), { recursive: true }));

    // The executable holds these
    ['index.js', 'config.js', 'package.json', 'libs'].forEach(name => fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true }));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(app, 'node_modules'));
}

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

async function until(what, condition) {
    for (let i = 0; i < 400; i++) {
        const result = await condition();
        if (result) return result;
        await Bun.sleep(25);
    }
    throw new Error('It did not happen: ' + what);
}

test.each(['Dockerfile', 'Dockerfile.gpu'])('the image of %s runs a task in test mode', async dockerfile => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-image-')));
    layOut(dockerfile, dir);
    expect(fs.readdirSync(path.join(dir, 'tests')).sort()).toEqual(['data', 'odm_options.json', 'odm_output.txt', 'processing_results']);

    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    const printed = path.join(dir, 'printed.txt');
    const fd = fs.openSync(printed, 'w');
    child = Bun.spawn([process.execPath, 'index.js', '--test', '--port', String(port)], { cwd: dir, stdin: 'ignore', stdout: fd, stderr: fd });
    fs.closeSync(fd);
    await until('the API answers', () => {
        if (child.exitCode !== null) throw new Error('The API stopped: ' + fs.readFileSync(printed, 'utf8'));
        return fetch(url + '/info').then(res => res.ok, () => false);
    });

    const form = new FormData();
    form.append('images', new Blob(['a photo']), 'photo.jpg');
    const { uuid } = await (await fetch(url + '/task/new', { method: 'POST', body: form })).json();
    await until('the task completes', async () => {
        const { status } = await (await fetch(`${url}/task/${uuid}/info`)).json();
        if (status.code === 30) throw new Error('The task failed: ' + status.errorMessage);
        return status.code === 40;
    });

    const res = await fetch(`${url}/task/${uuid}/download/all.zip`);
    expect(res.status).toBe(200);
    const zip = Buffer.from(await res.arrayBuffer());
    expect(zip.includes('odm_orthophoto/odm_orthophoto.tif')).toBe(true);
    expect(zip.includes('odm_dem/dsm.tif')).toBe(true);
});
