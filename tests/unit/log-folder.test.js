// The API starts and goes on when it cannot write its log file. Each case holds
// for every user: root can write into a folder without write permission.
const { test, expect, afterEach, setDefaultTimeout } = require('bun:test');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const LOG_FILE = 'NodeODX.log'; // The default instance name

setDefaultTimeout(30000);

const workspaces = [];
const children = [];

afterEach(async () => {
    const stopped = children.splice(0);
    stopped.forEach(child => child.kill('SIGKILL'));
    await Promise.all(stopped.map(child => child.exited));
    workspaces.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
});

function workspace() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-log-')));
    workspaces.push(dir);
    ['tests/data', 'tmp', 'logs'].forEach(folder => fs.mkdirSync(path.join(dir, folder), { recursive: true }));
    return dir;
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

async function until(condition) {
    for (let i = 0; i < 400; i++) {
        if (await condition()) return;
        await Bun.sleep(25);
    }
    throw new Error('It did not happen: ' + condition);
}

// Starts the API in test mode and waits until it answers. output() is what it printed.
async function start(dir, config, app = root) {
    const port = await freePort();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
    const printed = path.join(dir, 'printed.txt');
    const fd = fs.openSync(printed, 'w');
    const child = Bun.spawn([process.execPath, path.join(app, 'index.js'), '--config', path.join(dir, 'config.json'),
        '--test', '--port', String(port)], { cwd: dir, stdin: 'ignore', stdout: fd, stderr: fd });
    fs.closeSync(fd);
    children.push(child);
    const api = { url: 'http://127.0.0.1:' + port, output: () => fs.readFileSync(printed, 'utf8') };
    await until(async () => {
        if (child.exitCode !== null) throw new Error('The API stopped: ' + api.output());
        return fetch(api.url + '/info').then(res => res.ok, () => false);
    });
    return api;
}

const warnings = api => api.output().split('\n').filter(line => line.startsWith('warn: ') && line.includes('log file'));

// One warning, with the folder, the reason and the key
async function warnsOnce(api, folder, reason) {
    await until(() => warnings(api).length > 0);
    expect(warnings(api)).toHaveLength(1);
    expect(warnings(api)[0]).toContain(`Cannot write the log file in ${folder} (${reason}: `);
    expect(warnings(api)[0]).toContain('logger.logDirectory');
}

// Runs a task and waits until the console has the line about it
async function logsTask(api) {
    const form = new FormData();
    form.append('images', new Blob(['a photo']), 'photo.jpg');
    const { uuid } = await (await fetch(api.url + '/task/new', { method: 'POST', body: form })).json();
    await until(() => api.output().split('\n').some(line => line.startsWith('info: About to run') && line.includes(uuid)));
}

const refused = {
    'a missing folder': ['ENOENT', dir => path.join(dir, 'missing')],
    'a folder below a file': ['ENOTDIR', dir => path.join(dir, 'config.json', 'logs')],
    'a log file that cannot be opened': ['EISDIR', dir => {
        fs.mkdirSync(path.join(dir, 'logs', LOG_FILE));
        return path.join(dir, 'logs');
    }],
    'a full disk': ['ENOSPC', dir => {
        fs.symlinkSync('/dev/full', path.join(dir, 'logs', LOG_FILE));
        return path.join(dir, 'logs');
    }]
};

test.each(Object.keys(refused))('the API logs to the console with %s', async name => {
    const [reason, make] = refused[name];
    const dir = workspace();
    const folder = make(dir);
    const api = await start(dir, { logger: { logDirectory: folder } });
    await warnsOnce(api, folder, reason);
    await logsTask(api);
    expect(warnings(api)).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false);
});

test('the API logs to the console when it cannot write into its own folder', async () => {
    const dir = workspace();
    const app = path.join(dir, 'app');
    fs.mkdirSync(path.join(app, LOG_FILE), { recursive: true });
    ['index.js', 'config.js', 'config-default.json', 'package.json', 'libs', 'helpers', 'public', 'docs/swagger.json', 'tests/processing_results',
        'tests/odm_options.json', 'tests/odm_output.txt'].forEach(name => fs.cpSync(path.join(root, name), path.join(app, name), { recursive: true }));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(app, 'node_modules'));
    const api = await start(dir, {}, app);
    await warnsOnce(api, app, 'EISDIR');
    await logsTask(api);
});

test('the API goes on when the log folder is gone later', async () => {
    const dir = workspace();
    const folder = path.join(dir, 'logs');
    const api = await start(dir, { logger: { logDirectory: folder, maxFileSize: 2000 } });
    await until(() => fs.existsSync(path.join(folder, LOG_FILE)));
    expect(warnings(api)).toEqual([]);

    // The next file of the log has no folder
    fs.rmSync(folder, { recursive: true });
    for (let i = 0; i < 20 && warnings(api).length === 0; i++) await logsTask(api);
    await warnsOnce(api, folder, 'ENOENT');
    for (let i = 0; i < 3; i++) await logsTask(api);
    expect(warnings(api)).toHaveLength(1);
});

test('a daemon prints its log only when it has no log file', async () => {
    const dir = workspace();
    const folder = path.join(dir, 'logs');
    const file = path.join(folder, LOG_FILE);
    const daemon = await start(dir, { daemon: true, logger: { logDirectory: folder } });
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('Server has started'));
    expect(daemon.output()).not.toContain('info: ');

    const missing = path.join(dir, 'missing');
    const other = await start(dir, { daemon: true, logger: { logDirectory: missing } });
    await warnsOnce(other, missing, 'ENOENT');
    await logsTask(other);
});
