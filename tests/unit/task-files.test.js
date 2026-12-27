// The files a task takes from an archive and the files it returns, seen
// through the task API. The API runs without --test on a small engine made
// here, because test mode returns the sample results and not the task folder.
// Each case runs twice: with unzip and no 7z, where the API packs all.zip
// itself, and with 7z alone, which then unpacks and packs.
const { test, expect, describe, beforeAll, beforeEach, afterAll, afterEach } = require('bun:test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const net = require('net');
const zlib = require('zlib');

const appDir = path.join(__dirname, '..', '..');
const FILE = 0o100644;
const LINK = 0o120777;
const FIFO = 0o010644;

let work;
let sevenZip;
let elsewhere; // A file beside the tasks
let locked; // A 7z archive whose list needs a password
const servers = [];
const cleanups = [];

// ---------------------------------------------------------------------------
// Zip files

// entries: [{ name, data, mode, stored, zip64, flags }], mode 0 for none.
// before is data in front of the zip, which its offsets do not count
function makeZip(entries, { before = '', comment = '' } = {}) {
    const locals = [Buffer.from(before)];
    const central = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name);
        const data = Buffer.from(e.data || '');
        const packed = e.stored ? data : zlib.deflateRawSync(data);
        const sizes = Buffer.alloc(e.zip64 ? 20 : 0);
        if (e.zip64) {
            sizes.writeUInt16LE(1, 0);
            sizes.writeUInt16LE(16, 2);
            sizes.writeBigUInt64LE(BigInt(data.length), 4);
            sizes.writeBigUInt64LE(BigInt(packed.length), 12);
        }
        const common = Buffer.alloc(26);
        common.writeUInt16LE(e.zip64 ? 45 : 20, 0);
        common.writeUInt16LE(e.flags || 0, 2);
        common.writeUInt16LE(e.stored ? 0 : 8, 4);
        common.writeUInt32LE(0x5b990000, 6);
        common.writeUInt32LE(zlib.crc32(data), 10);
        common.writeUInt32LE(e.zip64 ? 0xffffffff : packed.length, 14);
        common.writeUInt32LE(e.zip64 ? 0xffffffff : data.length, 18);
        common.writeUInt16LE(name.length, 22);
        common.writeUInt16LE(sizes.length, 24);
        const mode = e.mode === undefined ? (/[/\\]$/.test(name.toString()) ? 0o040755 : FILE) : e.mode;
        const rest = Buffer.alloc(14);
        rest.writeUInt32LE((mode << 16) >>> 0, 6);
        rest.writeUInt32LE(offset, 10);
        locals.push(Buffer.from('504b0304', 'hex'), common, name, sizes, packed);
        central.push(Buffer.from('504b0102', 'hex'), Buffer.from([20, mode ? 3 : 0]), common, rest, name, sizes);
        offset += 30 + name.length + sizes.length + packed.length;
    }
    const list = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.write('504b0506', 0, 'hex');
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(comment.length, 20);
    return Buffer.concat(locals.concat(list, end, Buffer.from(comment, 'latin1')));
}

// { name: content } of the entries of a zip file, without the folders
function readZip(archive) {
    const end = archive.length - 22;
    expect(archive.readUInt32LE(end)).toBe(0x06054b50);
    const files = {};
    let at = archive.readUInt32LE(end + 16);
    for (let i = 0; i < archive.readUInt16LE(end + 10); i++) {
        const nameLength = archive.readUInt16LE(at + 28);
        const name = archive.toString('utf8', at + 46, at + 46 + nameLength);
        const local = archive.readUInt32LE(at + 42);
        const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
        const data = archive.subarray(start, start + archive.readUInt32LE(at + 20));
        if (!name.endsWith('/')) files[name] = (archive.readUInt16LE(at + 10) === 8 ? zlib.inflateRawSync(data) : data).toString();
        at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    }
    return files;
}

// ---------------------------------------------------------------------------
// The API and its engine

const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
};

// A folder that is the whole PATH of the API. A cancel needs ps.
function makePath(name, tools) {
    const folder = path.join(work, name);
    fs.mkdirSync(folder);
    for (const [tool, file] of Object.entries(tools)) fs.symlinkSync(file, path.join(folder, tool));
    return folder;
}

function makeEngine(folder) {
    write(path.join(folder, 'VERSION'), '0.0.0\n');
    write(path.join(folder, 'modules', '__init__.py'), '');
    write(path.join(folder, 'modules', 'context.py'), '');
    write(path.join(folder, 'modules', 'config.py'), [
        'def config(argv=None, parser=None):',
        "    parser.add_argument('--align', type=str, default=None, help='Path of an alignment file')",
        ''
    ].join('\n'));
    // Writes a few results, then runs the steps of the test, if any
    write(path.join(folder, 'run.sh'), [
        '#!/bin/sh',
        'PATH=/usr/bin:/bin',
        'echo "engine arguments: $*"',
        'while [ $# -gt 1 ]; do [ "$1" = --project-path ] && data="$2"; shift; done',
        'engine="$PWD"',
        'cd "$data/$1" || exit 1',
        'mkdir -p odm_report',
        'echo cameras > cameras.json',
        'echo stats > odm_report/stats.json',
        'echo "[]" > images.json',
        'if [ -e "$engine/steps.sh" ]; then . "$engine/steps.sh"; fi',
        'exit 0',
        ''
    ].join('\n'));
    fs.chmodSync(path.join(folder, 'run.sh'), 0o755);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

// Runs inside the API. While the file "swap" is there, all.zip changes right after
// the download route has looked at it, which no file permission could do for every user.
const SWAP = `
const fs = require('fs');
const lstatSync = fs.lstatSync;
fs.lstatSync = (file, ...args) => {
    const stats = lstatSync(file, ...args);
    if (String(file).endsWith('all.zip') && fs.existsSync('swap')) {
        const kind = fs.readFileSync('swap', 'utf8');
        fs.unlinkSync('swap');
        fs.unlinkSync(file);
        if (kind === 'loop') fs.symlinkSync('all.zip', file);
        if (kind === 'folder') fs.mkdirSync(file);
    }
    return stats;
};
`;

// While the file "hold" is in the folder of the API, a build of all.zip stops with a part of
// the archive written and makes the file "held". It goes on when "hold" is gone, or fails at
// once when "hold" says so. A build that starts while "held" is there does not stop.
// HOLD does it for the archiver, inside the API, and hold7z for 7z, which ends when its API is gone.
const HOLD = `
const fs = require('fs');
const createWriteStream = fs.createWriteStream;
fs.createWriteStream = (file, ...args) => {
    const stream = createWriteStream(file, ...args);
    if (String(file).endsWith('all.zip') && fs.existsSync('hold') && !fs.existsSync('held')) {
        const end = stream.end;
        stream.end = (...data) => {
            const fails = fs.readFileSync('hold', 'utf8') === 'fail';
            fs.writeFileSync('held', '');
            if (fails) return stream.destroy(new Error('The build fails'));
            const wait = setInterval(() => {
                if (fs.existsSync('hold')) return;
                clearInterval(wait);
                end.apply(stream, data);
            }, 20);
            return stream;
        };
    }
    return stream;
};
`;
// Writes the pid of every process that the API signals to the file "signals"
const SIGNALS = `
const { appendFileSync } = require('fs');
const kill = process.kill;
process.kill = (pid, ...args) => {
    appendFileSync('signals', pid + '\\n');
    return kill.call(process, pid, ...args);
};
`;
// The postprocessing script starts this tool when the API folder holds a point cloud. It does
// not end by itself while the script waits for it, for up to 10 seconds.
const ENTWINE = `#!/bin/sh
PATH=/usr/bin:/bin
echo $$ > engine/pid.tmp
mv engine/pid.tmp engine/pid-script
i=0
while kill -0 $PPID && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done
`;
// Shortens the limits for the end of an engine
const LIMITS = { silence: 1500, total: 5000, forced: 500 };
const SHORT = `Object.assign(require(${JSON.stringify(path.join(appDir, 'libs', 'EngineProcess.js'))}).limits, ${JSON.stringify(LIMITS)});`;
const hold7z = file => `#!/bin/sh
PATH=/usr/bin:/bin
if [ "$1" = a ] && [ -e ../../hold ] && [ ! -e ../../held ]; then
    echo part > all.zip
    grep -q fail ../../hold && result=2
    touch ../../held
    [ "$result" ] && exit "$result"
    while [ -e ../../hold ] && kill -0 $PPID; do sleep 0.05; done
    kill -0 $PPID || exit 1
    rm all.zip
fi
exec "${file}" "$@"
`;

// cwd is the folder of an API that ran before, to start it again
async function startApi(toolPath, flags = [], { runtimeFlags = [], cwd, env = {}, attempts = 3 } = {}) {
    if (!cwd) {
        cwd = fs.mkdtempSync(path.join(work, 'api-'));
        ['tmp', 'data'].forEach(folder => fs.mkdirSync(path.join(cwd, folder)));
        makeEngine(path.join(cwd, 'engine'));
    }
    const engine = path.join(cwd, 'engine');
    const port = await freePort();
    const child = Bun.spawn([process.execPath, ...runtimeFlags, path.join(appDir, 'index.js'), '--odx_path', engine, '--port', String(port)].concat(flags), {
        cwd, env: { ...process.env, ...env, PATH: toolPath }, stdout: 'ignore', stderr: 'ignore'
    });
    const api = { cwd, engine, child, url: 'http://127.0.0.1:' + port };
    servers.push(child);
    for (let i = 0; i < 150; i++) {
        // Another program may have taken the port meanwhile
        if (child.exitCode !== null && attempts > 1) {
            return startApi(toolPath, flags, { runtimeFlags, cwd, env, attempts: attempts - 1 });
        }
        try {
            await fetch(api.url + '/info');
            return api;
        } catch (e) {
            await Bun.sleep(100);
        }
    }
    throw new Error('API did not start');
}

// Creates a task and returns its uuid and folder
async function createTask(api, fields, files = []) {
    const form = new FormData();
    for (const [name, value] of Object.entries({ skipPostProcessing: 'true', ...fields })) {
        form.append(name, typeof value === 'string' ? value : JSON.stringify(value));
    }
    files.forEach(f => form.append('images', new Blob([f.data]), f.name));
    const created = await (await fetch(api.url + '/task/new', { method: 'POST', body: form })).json();
    expect(created.error).toBeUndefined();
    return { uuid: created.uuid, folder: path.join(api.cwd, 'data', created.uuid) };
}

// Creates a task, waits for its end and returns its info, output and folder
async function runTask(api, fields, files = [], status = 40) {
    const task = await createTask(api, fields, files);
    return { ...task, ...await finish(api, task.uuid, status) };
}

async function finish(api, uuid, status, message = status === 30) {
    for (let i = 0; i < 1000; i++) { // A large task takes a while on a busy machine
        const info = await (await fetch(`${api.url}/task/${uuid}/info?with_output=0`)).json();
        if ([30, 40, 50].includes(info.status.code)) {
            expect(info.status).toEqual({ code: status, ...(message ? { errorMessage: expect.any(String) } : {}) });
            return { info, output: info.output };
        }
        await Bun.sleep(50);
    }
    throw new Error('The task did not end');
}

async function until(condition) {
    for (let i = 0; i < 400; i++) {
        if (await condition()) return;
        await Bun.sleep(20);
    }
    throw new Error('It did not happen: ' + condition);
}

async function restart(api, uuid, ...expected) {
    const res = await fetch(api.url + '/task/restart', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uuid })
    });
    expect(await res.json()).toEqual({ success: true });
    if (expected.length > 0) return finish(api, uuid, ...expected);
}

async function cancel(api, uuid) {
    const res = await fetch(api.url + '/task/cancel', { method: 'POST', body: new URLSearchParams({ uuid }) });
    expect(await res.json()).toEqual({ success: true });
}

const download = (api, uuid) => fetch(`${api.url}/task/${uuid}/download/all.zip`);
const results = async (api, uuid) => readZip(Buffer.from(await (await download(api, uuid)).arrayBuffer()));
const photo = { name: 'photo.jpg', data: 'a photo' };

// Every entry of a folder: "path" of a file, "path/" of a folder, "path ->" of anything else
function tree(folder, prefix = '') {
    return fs.readdirSync(folder, { withFileTypes: true }).flatMap(e => {
        if (e.isDirectory()) return [prefix + e.name + '/'].concat(tree(path.join(folder, e.name), prefix + e.name + '/'));
        return [prefix + e.name + (e.isFile() ? '' : ' ->')];
    }).sort();
}

// Serves archives to zipurl
let archives;
const served = {};
const zipurl = data => {
    const name = '/' + Object.keys(served).length + '.zip';
    served[name] = data;
    return `http://127.0.0.1:${archives.address().port}${name}`;
};

beforeAll(async () => {
    work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidm-task-files-')));
    elsewhere = path.join(work, 'elsewhere', 'file.txt');
    write(elsewhere, 'not of the task');

    sevenZip = Bun.which('7z');
    if (!sevenZip) {
        const got = Bun.spawnSync([path.join(appDir, 'scripts', 'get-7zip.sh'), 'linux-x64', path.join(work, '7zip')]);
        if (got.exitCode !== 0) throw new Error('No 7z on the PATH, and the download failed: ' + got.stderr);
        sevenZip = got.stdout.toString().trim();
    }

    const lockedFile = path.join(work, 'locked.7z');
    const made = Bun.spawnSync([sevenZip, 'a', '-pfake-for-tests-1', '-mhe=on', lockedFile, elsewhere]);
    if (made.exitCode !== 0) throw new Error('Could not make a 7z archive: ' + made.stdout);
    locked = fs.readFileSync(lockedFile);

    archives = http.createServer((req, res) => res.end(served[req.url]));
    await new Promise(resolve => archives.listen(0, '127.0.0.1', resolve));
}, 120000);

afterAll(async () => {
    // An API that still runs, or writes its task list as it ends, would add files to the folder
    servers.forEach(child => child.kill('SIGKILL'));
    await Promise.all(servers.map(child => child.exited));
    cleanups.forEach(cleanup => cleanup());
    if (archives) archives.close();
    fs.rmSync(work, { recursive: true, force: true });
});

const RECONSTRUCTION_SEED = {
    'opensfm/exif/IMG_0001.JPG.exif': '{"camera": "one"}',
    'opensfm/exif/IMG_0002.JPG.exif': '{"camera": "two"}',
    'opensfm/camera_models.json': '{"models": 1}',
    'opensfm/reference_lla.json': '{"latitude": 1}',
    'opensfm/split_merge_stop_at_reconstruction.txt': ''
};
const TOOLCHAIN_SEED = {
    'opensfm/camera_models.json': '{"models": 1}',
    'opensfm/reference_lla.json': '{"latitude": 1}',
    'opensfm/reconstruction.json': '[' + '{"cameras": {}},'.repeat(5000) + '{}]',
    'opensfm/tracks.csv': 'OPENSFM_TRACKS_VERSION_v2\n',
    'opensfm/rs_done.txt': 'Done!\n',
    'opensfm/features/empty': '',
    'opensfm/matches/empty': '',
    'opensfm/exif/empty': ''
};
// The engine writes its seed with Python's zipfile, which stores no mode for the empty files it adds
const seedOf = files => makeZip(Object.entries(files).map(([name, data]) => ({ name, data, mode: data === '' ? 0o000600 : FILE })));

const tools = [
    ['with unzip and without 7z', () => makePath('unzip-only', { python3: Bun.which('python3'), ps: Bun.which('ps'), unzip: Bun.which('unzip') })],
    ['with 7z', () => makePath('7z-only', { python3: Bun.which('python3'), ps: Bun.which('ps'), '7z': sevenZip })]
];

describe.each(tools)('%s', (label, toolPath) => {
    const with7z = label === 'with 7z';
    let bin;
    let api;

    beforeAll(async () => {
        bin = toolPath();
        api = await startApi(bin);
    }, 60000);

    const withSteps = async (steps, fn) => {
        const file = path.join(api.engine, 'steps.sh');
        fs.writeFileSync(file, steps);
        try {
            return await fn();
        } finally {
            fs.unlinkSync(file);
        }
    };

    test('the seed of a split job arrives whole', async () => {
        for (const seed of [RECONSTRUCTION_SEED, TOOLCHAIN_SEED]) {
            const task = await runTask(api, { outputs: ['opensfm', 'images'] }, [photo, { name: 'seed.zip', data: seedOf(seed) }]);
            expect(await results(api, task.uuid)).toEqual({ ...seed, 'images/photo.jpg': 'a photo' });
            expect(task.output.filter(line => line.includes('Left out'))).toEqual([]);
        }

        // The outputs that the engine asks for in the first of the two jobs
        const task = await runTask(api, {
            outputs: ['opensfm/matches', 'opensfm/features', 'opensfm/reconstruction.json', 'opensfm/tracks.csv', 'opensfm/rs_done.txt', 'cameras.json']
        }, [photo, { name: 'seed.zip', data: seedOf(TOOLCHAIN_SEED) }]);
        const { 'opensfm/reconstruction.json': reconstruction, 'opensfm/tracks.csv': tracks, 'opensfm/rs_done.txt': corrected } = TOOLCHAIN_SEED;
        expect(await results(api, task.uuid)).toEqual({
            'opensfm/matches/empty': '', 'opensfm/features/empty': '',
            'opensfm/reconstruction.json': reconstruction, 'opensfm/tracks.csv': tracks, 'opensfm/rs_done.txt': corrected, 'cameras.json': 'cameras\n'
        });
    });

    test('a seed keeps its accepted files and the output names the others', async () => {
        const others = [
            { name: 'all.zip', data: 'x' },
            { name: 'task_output.txt', data: elsewhere, mode: LINK, stored: true },
            { name: 'images.json', data: elsewhere, mode: LINK },
            { name: 'images/linked.jpg', data: elsewhere, mode: LINK },
            { name: 'images/pipe.jpg', data: '', mode: FIFO },
            { name: 'images/sub/deep.jpg', data: 'x' },
            { name: 'images/..', data: 'x' },
            { name: 'images-2.jpg', data: 'x' },
            { name: 'imagesX', data: 'x' },
            { name: 'opensfm/image_list.txt', data: 'x' },
            { name: 'opensfm/exif', data: path.dirname(elsewhere), mode: LINK },
            { name: 'opensfm/tracks.csv/', data: '' },
            { name: 'opensfm/tracks.csv', data: '', mode: 0o040755 },
            { name: '', data: '', mode: 0o040755 },
            { name: 'odm_dem/', data: '' },
            { name: '../outside.txt', data: 'x' },
            { name: '/outside.txt', data: 'x' },
            { name: 'two\nlines.txt', data: 'x' }
        ];
        const seed = makeZip([
            { name: 'images/' }, { name: 'opensfm/' }, { name: 'opensfm/exif/' },
            { name: 'opensfm/tracks.csv', data: 'the tracks' },
            { name: 'images/seeded.jpg', data: 'a seeded photo' }
        ].concat(others));

        const task = await runTask(api, { outputs: ['images', 'opensfm'] }, [photo, { name: 'seed.zip', data: seed }]);
        expect(task.output.filter(line => line.startsWith('Left out of seed.zip: ')))
            .toEqual(others.map(e => 'Left out of seed.zip: ' + JSON.stringify(e.name)));
        expect(tree(task.folder)).toEqual([
            'all.zip', 'cameras.json', 'gcp/', 'images/', 'images.json', 'images/photo.jpg', 'images/seeded.jpg',
            'odm_report/', 'odm_report/stats.json', 'opensfm/', 'opensfm/tracks.csv', 'task_output.txt'
        ].sort());
        expect(await results(api, task.uuid)).toEqual({
            'images/photo.jpg': 'a photo', 'images/seeded.jpg': 'a seeded photo', 'opensfm/tracks.csv': 'the tracks'
        });
        expect(fs.readFileSync(elsewhere, 'utf8')).toBe('not of the task');
        expect(fs.existsSync(path.join(api.cwd, 'data', 'outside.txt'))).toBe(false);
    });

    test('an archive gives the images its regular files only', async () => {
        const archive = makeZip([
            { name: 'one.jpg', data: 'one' },
            { name: 'flight/' },
            { name: 'flight/two.jpg', data: 'two', stored: true },
            { name: 'flight\\three.jpg', data: 'three', mode: 0 },
            { name: 'caffè.jpg', data: 'four', flags: 0x800 },
            { name: Buffer.from('caff\x8a.png', 'latin1'), data: 'five', mode: 0 },
            { name: '../six.jpg', data: 'six' },
            { name: 'geo.txt', data: 'EPSG:4326\n' },
            { name: 'linked.jpg', data: elsewhere, mode: LINK },
            { name: 'one.jpg', data: elsewhere, mode: LINK, stored: true },
            { name: 'gcp_list.txt', data: '/no/such/file', mode: LINK },
            { name: 'folder', data: path.dirname(elsewhere), mode: LINK },
            { name: 'folder/seven.jpg', data: 'seven' },
            { name: 'pipe.jpg', data: '', mode: FIFO }
        ]);
        const expected = {
            'images/one.jpg': 'one', 'images/two.jpg': 'two', 'images/three.jpg': 'three', 'images/caffè.jpg': 'four',
            'images/caff\x8a.png': 'five', 'images/six.jpg': 'six', 'images/seven.jpg': 'seven', 'gcp/geo.txt': 'EPSG:4326\n'
        };
        for (const [fields, files] of [
            [{ zipurl: zipurl(archive) }, []],
            [{}, [{ name: 'zipurl.zip', data: archive }]]
        ]) {
            const task = await runTask(api, { ...fields, outputs: ['images', 'gcp'] }, files);
            expect(tree(path.join(task.folder, 'images')).concat(tree(path.join(task.folder, 'gcp'))))
                .toEqual(Object.keys(expected).map(name => path.basename(name)).filter(name => name !== 'geo.txt').sort().concat('geo.txt'));
            expect(await results(api, task.uuid)).toEqual(expected);
        }
        expect(fs.readdirSync(path.dirname(elsewhere))).toEqual(['file.txt']);
        expect((await fetch(api.url + '/info')).status).toBe(200);
    });

    test('an archive may hold zip64 sizes', async () => {
        const archive = makeZip([{ name: 'a.jpg', data: 'a'.repeat(5000), zip64: true }, { name: 'b.jpg', data: 'b' }]);
        const task = await runTask(api, { zipurl: zipurl(archive), outputs: ['images'] });
        expect(await results(api, task.uuid)).toEqual({ 'images/a.jpg': 'a'.repeat(5000), 'images/b.jpg': 'b' });
    });

    test('an archive may follow other data and may have any comment', async () => {
        const entries = [{ name: 'a.jpg', data: 'a'.repeat(5000) }, { name: 'b.jpg', data: 'b' }];
        const signature = 'PK\x05\x06';
        for (const archive of [
            makeZip(entries, { before: 'some other data' }),
            makeZip(entries, { comment: `${signature} is the signature that ends a zip archive` }),
            makeZip(entries, { comment: signature + '\0'.repeat(18) }), // Reads as the end of an empty archive
            makeZip(entries, { before: 'some other data', comment: signature.repeat(20) })
        ]) {
            const task = await runTask(api, { zipurl: zipurl(archive), outputs: ['images'] });
            expect(await results(api, task.uuid)).toEqual({ 'images/a.jpg': 'a'.repeat(5000), 'images/b.jpg': 'b' });
        }
    });

    test('an archive that needs a password fails the task', async () => {
        const zip = makeZip([{ name: 'a.jpg', data: 'a'.repeat(100), flags: 1 }]);
        for (const [fields, files] of [
            [{ zipurl: zipurl(zip) }, []],
            [{}, [photo, { name: 'seed.zip', data: makeZip([{ name: 'images/a.jpg', data: 'a'.repeat(100), flags: 1 }]) }]],
            [{ zipurl: zipurl(locked) }, []]
        ]) {
            const task = await runTask(api, fields, files, 30);
            expect(task.info.status.errorMessage).toStartWith('Could not extract .zip file, ');
            const removed = await fetch(api.url + '/task/remove', { method: 'POST', body: new URLSearchParams({ uuid: task.uuid }) });
            expect(await removed.json()).toEqual({ success: true });
        }
    });

    test('a name longer than 255 bytes is left out', async () => {
        const longest = 'x'.repeat(251) + '.jpg';
        const longer = ['x'.repeat(252) + '.jpg', 'è'.repeat(126) + '.jpg'];
        const kept = [{ name: 'a.jpg', data: 'a' }, { name: longest, data: 'longest' }];
        const expected = { 'images/a.jpg': 'a', ['images/' + longest]: 'longest' };

        const images = makeZip(kept.concat(longer.map(name => ({ name, data: 'x' }))));
        const one = await runTask(api, { zipurl: zipurl(images), outputs: ['images'] });
        expect(await results(api, one.uuid)).toEqual(expected);

        const seed = makeZip(kept.concat(longer.map(name => ({ name, data: 'x' }))).map(e => ({ ...e, name: 'images/' + e.name })));
        const two = await runTask(api, { outputs: ['images'] }, [photo, { name: 'seed.zip', data: seed }]);
        expect(await results(api, two.uuid)).toEqual({ ...expected, 'images/photo.jpg': 'a photo' });
        expect(two.output.filter(line => line.startsWith('Left out of seed.zip: '))).toEqual([
            `Left out of seed.zip: "${('images/' + longer[0]).slice(0, 255)}..."`, `Left out of seed.zip: "images/${longer[1]}"`
        ]);
    });

    test('the task output names the first entries left out and counts the rest', async () => {
        const tail = 'x'.repeat(2000);
        const others = Array.from({ length: 20000 }, (_, i) => ({ name: `other/${i}/${tail}`, data: '', stored: true }));
        const kept = Array.from({ length: 5000 }, (_, i) => ({ name: `opensfm/exif/IMG_${i}.JPG.exif`, data: String(i) }));
        const lines = task => task.output.filter(line => line.startsWith('Left out of seed.zip: '));

        // A large split job
        const large = await runTask(api, { outputs: ['opensfm'] }, [photo, { name: 'seed.zip', data: makeZip(kept.concat(others.slice(0, 101))) }]);
        expect(await results(api, large.uuid)).toEqual(Object.fromEntries(kept.map(e => [e.name, e.data])));
        expect(lines(large)).toEqual(others.slice(0, 100)
            .map(e => `Left out of seed.zip: "${e.name.slice(0, 255)}..."`).concat('Left out of seed.zip: 1 more'));

        // The list of an archive has a limit
        const full = await runTask(api, {}, [photo, { name: 'seed.zip', data: makeZip(others) }], 30);
        expect(full.info.status.errorMessage).toBe('Could not extract .zip file, the archive has too many entries');
        expect(lines(full)).toEqual([]);
    }, 60000);

    test('the task output names each zip file that is ignored', async () => {
        const ignored = name => `Ignored zip file ${JSON.stringify(name)}: among the images, only an uploaded seed.zip is unpacked`;
        const lines = async task => {
            const output = await (await fetch(`${api.url}/task/${task.uuid}/output`)).json();
            return output.filter(line => line.includes('Ignored')).sort();
        };
        const inner = makeZip([{ name: 'inner.jpg', data: 'x' }]);
        const odd = 'two\nlines "è".ZIP';
        const seed = makeZip([{ name: 'images/seeded.jpg', data: 'seeded' }, { name: 'images/seed.zip', data: inner }, { name: 'images/' + odd, data: inner }]);
        const images = makeZip([{ name: 'a.jpg', data: 'a' }, { name: 'zipurl.zip', data: inner }, { name: 'seed.zip', data: inner }, { name: odd, data: inner }]);

        // A name with a line break, which FormData would not send as it is
        const body = Buffer.concat([
            Buffer.from("--limit\r\nContent-Disposition: form-data; name=\"images\"; filename*=utf-8''" + encodeURIComponent(odd) + '\r\nContent-Type: application/zip\r\n\r\n'),
            inner, Buffer.from('\r\n--limit--\r\n')
        ]);
        const headers = { 'Content-Type': 'multipart/form-data; boundary=limit' };
        const alone = await (await fetch(api.url + '/task/new', { method: 'POST', headers, body })).json();
        await finish(api, alone.uuid, 40);
        expect(await lines(alone)).toEqual([ignored(odd)]);

        const outputs = ['images'];
        const uploaded = await runTask(api, { outputs }, [photo, { name: 'photos.zip', data: inner }, { name: 'Seed.zip', data: 'not an archive' }]);
        expect(await lines(uploaded)).toEqual(['Seed.zip', 'photos.zip'].map(ignored));
        expect(await results(api, uploaded.uuid)).toEqual({ 'images/photo.jpg': 'a photo' });

        const seeded = await runTask(api, { outputs }, [photo, { name: 'seed.zip', data: seed }]);
        expect(await lines(seeded)).toEqual(['seed.zip', odd].map(ignored));
        expect(await results(api, seeded.uuid)).toEqual({ 'images/photo.jpg': 'a photo', 'images/seeded.jpg': 'seeded' });

        const fetched = await runTask(api, { zipurl: zipurl(images), outputs });
        expect(await lines(fetched)).toEqual(['seed.zip', odd, 'zipurl.zip'].map(ignored));
        expect(await results(api, fetched.uuid)).toEqual({ 'images/a.jpg': 'a' });

        const many = Array.from({ length: 102 }, (_, i) => ({ name: `${i}.zip`, data: inner }));
        const full = await lines(await runTask(api, { zipurl: zipurl(makeZip(many.concat({ name: 'a.jpg', data: 'a' }))) }));
        expect(full.length).toBe(101);
        expect(new Set(full).size).toBe(101);
        expect(full.filter(line => many.some(e => line === ignored(e.name))).length).toBe(100);
        expect(full).toContain('Ignored zip files: 2 more');
    }, 60000);

    test('the task output has no line about the archives that a task is created from', async () => {
        const seed = makeZip([{ name: 'images/seeded.jpg', data: 'seeded' }]);
        const images = makeZip([{ name: 'a.jpg', data: 'a' }]);
        for (const [fields, files] of [[{}, [photo]], [{}, [photo, { name: 'seed.zip', data: seed }]], [{ zipurl: zipurl(images) }, []]]) {
            const task = await runTask(api, fields, files);
            expect(task.output.filter(line => /ignored|\.zip/i.test(line) && !/^Compressing /.test(line))).toEqual([]);
        }
    });

    test('a file that is no whole zip archive fails the task with an error', async () => {
        const archive = makeZip([{ name: 'a.jpg', data: 'a', stored: true }]);
        const wrongData = Buffer.from(archive);
        wrongData[30 + 'a.jpg'.length] ^= 1; // The checksum no longer fits
        const wrongList = Buffer.from(archive);
        wrongList.writeUInt32LE(0, wrongList.length - 22 - 46 - 'a.jpg'.length);

        const tar = path.join(work, label + '.tar');
        const folder = fs.mkdtempSync(path.join(work, 'tar-'));
        write(path.join(folder, 'a.jpg'), 'a');
        expect(Bun.spawnSync(['tar', '-cf', tar, '-C', folder, 'a.jpg']).exitCode).toBe(0);

        for (const data of [Buffer.from('not found'), wrongData, wrongList, fs.readFileSync(tar)]) {
            const task = await runTask(api, { zipurl: zipurl(data) }, [], 30);
            expect(task.info.status.errorMessage).toStartWith('Could not extract .zip file, ');
        }
    });

    test('outputs takes relative paths and leaves other values out', async () => {
        const steps = [
            'echo images.json > @list', 'echo images.json > ./-x', 'echo x > "a name.txt"', 'echo x > other.txt'
        ].join('\n');
        await withSteps(steps, async () => {
            const kept = { 'cameras.json': 'cameras\n', 'odm_report/stats.json': 'stats\n', 'a name.txt': 'x\n' };
            const mixed = [5, null, true, { a: 1 }, ['images.json'], '@list', './@list', '-x', '../-x', '-x!cameras.json', '-sdel',
                'cameras.json\0', '*\0', '{1..99999999}*', 'cameras.json', 'odm_report', '../a name.txt', 'missing.txt'];
            const task = await runTask(api, { outputs: mixed }, [photo]);
            expect(await results(api, task.uuid)).toEqual(kept);

            // Nothing to return is an archive without files
            const none = await runTask(api, { outputs: ['missing.txt', 5] }, [photo]);
            expect(await results(api, none.uuid)).toEqual({});
        });
        expect((await fetch(api.url + '/info')).status).toBe(200);
    });

    test('a task made with imagesPath returns the images it was made from', async () => {
        // A folder on the same device gives hard links, one on another device symbolic links
        const shared = fs.mkdtempSync('/dev/shm/aidm-task-files-');
        cleanups.push(() => fs.rmSync(shared, { recursive: true, force: true }));
        const own = fs.mkdtempSync(path.join(work, 'photos-'));
        const device = fs.statSync(work).dev;

        for (const root of [own, shared]) {
            write(path.join(root, 'flight', 'IMG_0001.JPG'), 'first');
            write(path.join(root, 'raw', '2'), 'second');
            write(path.join(root, 'flight', 'align.tif'), 'alignment');
            fs.symlinkSync('../raw/2', path.join(root, 'flight', 'IMG_0002.JPG'));

            const node = await startApi(bin, ['--images_root', root]);
            const symbolic = fs.statSync(root).dev !== device;
            const task = await runTask(node, { imagesPath: path.join(root, 'flight'), outputs: ['images', 'gcp'] });
            const check = async () => {
                const files = await results(node, task.uuid);
                expect(Object.keys(files).sort()).toEqual(['gcp/align.tif', 'images/IMG_0001.JPG', 'images/IMG_0002.JPG']);
                // Without 7z a symbolic link is packed as a link
                if (with7z || !symbolic) expect(Object.values(files).sort()).toEqual(['alignment', 'first', 'second']);
                expect(tree(path.join(task.folder, 'images'))).toEqual(['IMG_0001.JPG', 'IMG_0002.JPG'].map(n => n + (symbolic ? ' ->' : '')));
            };
            await check();
            expect(task.output.find(line => line.startsWith('engine arguments:'))).toContain('--align ');
            await restart(node, task.uuid, 40);
            await check();
            expect(fs.readFileSync(path.join(root, 'flight', 'IMG_0001.JPG'), 'utf8')).toBe('first');
        }
    }, 60000);

    test('the results hold the files of the task and the links inside it', async () => {
        const steps = [
            'mkdir -p submodels/one/images', 'ln -s ../../../images/photo.jpg submodels/one/images/photo.jpg',
            `ln -s "${elsewhere}" odm_report/file.txt`, `ln -s "${path.dirname(elsewhere)}" odm_report/folder`,
            `ln -s "${elsewhere}" images/file.jpg`, `ln -s "${elsewhere}" all.zip`,
            `ln -sf "${elsewhere}" task_output.txt`, 'mkfifo odm_report/pipe images/pipe.jpg'
        ].join('\n');
        await withSteps(steps, async () => {
            const task = await runTask(api, { outputs: ['odm_report', 'images', 'submodels', 'task_output.txt'] }, [photo]);
            const files = await results(api, task.uuid);
            expect(Object.keys(files).sort()).toEqual([
                'images/photo.jpg', 'odm_report/stats.json', 'submodels/one/images/photo.jpg', 'task_output.txt'
            ]);
            expect(files['task_output.txt']).toContain('engine arguments:');
            if (with7z) expect(files['submodels/one/images/photo.jpg']).toBe('a photo');
        });
        expect(fs.readFileSync(elsewhere, 'utf8')).toBe('not of the task');
        expect(fs.readdirSync(path.dirname(elsewhere))).toEqual(['file.txt']);
    });

    test('a task runs again only on its own files', async () => {
        const task = await runTask(api, { outputs: ['cameras.json', 'odm_report'] }, [photo, { name: 'geo.txt', data: 'EPSG:4326\n' }]);
        const entry = path.join(task.folder, 'odm_report', 'extra.txt');

        // The archive of a new run holds what that run returns
        fs.writeFileSync(entry, 'x');
        await restart(api, task.uuid, 40);
        expect(Object.keys(await results(api, task.uuid)).sort()).toEqual(['cameras.json', 'odm_report/extra.txt', 'odm_report/stats.json']);
        fs.unlinkSync(entry);
        await restart(api, task.uuid, 40);
        expect(Object.keys(await results(api, task.uuid)).sort()).toEqual(['cameras.json', 'odm_report/stats.json']);

        for (const target of [elsewhere, path.join(work, 'missing', 'file.txt')]) {
            fs.symlinkSync(target, entry);
            const { info } = await restart(api, task.uuid, 30);
            expect(info.status.errorMessage)
                .toBe('Could not start process (odm_report/extra.txt is not a file of the task)');
            expect(fs.readlinkSync(entry)).toBe(target); // Nothing is removed
            fs.unlinkSync(entry);
        }

        // A file that is gone fails the task and not the API
        fs.unlinkSync(path.join(task.folder, 'gcp', 'geo.txt'));
        const { info } = await restart(api, task.uuid, 30);
        expect(info.status.errorMessage).toStartWith('Could not start process (ENOENT');
        expect((await fetch(api.url + '/info')).status).toBe(200);
    });

    test('a task does not run with a pipe or a socket in its folder', async () => {
        const task = await runTask(api, { outputs: ['odm_report'] }, [photo]);
        const entry = path.join(task.folder, 'odm_report', 'extra.txt');
        const pipe = () => expect(Bun.spawnSync(['mkfifo', entry]).exitCode).toBe(0);
        const socket = () => {
            const server = net.createServer();
            cleanups.push(() => server.close());
            // A socket path has to be short
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), 's-'));
            cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
            return new Promise(resolve => server.listen(path.join(folder, 's'), () => {
                fs.renameSync(path.join(folder, 's'), entry);
                resolve();
            }));
        };
        for (const make of [pipe, socket]) {
            await make();
            const { info } = await restart(api, task.uuid, 30);
            expect(info.status.errorMessage).toBe('Could not start process (odm_report/extra.txt is not a file of the task)');
            expect(fs.lstatSync(entry).isFile()).toBe(false); // Nothing is removed
            fs.unlinkSync(entry);
        }
        await restart(api, task.uuid, 40);
    });

    test('the download serves the all.zip of the last run', async () => {
        const task = await runTask(api, { outputs: ['cameras.json'] }, [photo]);
        const archive = path.join(task.folder, 'all.zip');
        const served = await download(api, task.uuid);
        expect(served.headers.get('content-type')).toBe('application/zip');
        expect(served.headers.get('content-length')).toBe(String(fs.statSync(archive).size));

        fs.unlinkSync(archive);
        expect(await (await download(api, task.uuid)).json()).toEqual({ error: 'Asset not ready' });
        fs.symlinkSync(elsewhere, archive);
        expect(await (await download(api, task.uuid)).json()).toEqual({ error: 'Asset not ready' });
        fs.unlinkSync(archive);
        fs.mkdirSync(archive);
        expect(await (await download(api, task.uuid)).json()).toEqual({ error: 'Asset not ready' });
    });

    test('a download answers "Asset not ready" when the archive cannot be opened', async () => {
        const preload = path.join(work, label + '.js');
        fs.writeFileSync(preload, SWAP);
        const node = await startApi(bin, [], { runtimeFlags: ['--preload', preload] });
        const task = await runTask(node, { outputs: ['cameras.json'] }, [photo]);
        const archive = path.join(task.folder, 'all.zip');
        const data = fs.readFileSync(archive);

        for (const kind of ['gone', 'loop', 'folder']) {
            fs.writeFileSync(path.join(node.cwd, 'swap'), kind);
            const res = await download(node, task.uuid);
            expect(await res.json()).toEqual({ error: 'Asset not ready' });
            expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
            expect(res.headers.get('content-disposition')).toBeNull();
            expect(fs.existsSync(path.join(node.cwd, 'swap'))).toBe(false);

            fs.rmSync(archive, { recursive: true, force: true });
            fs.writeFileSync(archive, data);
            expect(await results(node, task.uuid)).toEqual({ 'cameras.json': 'cameras\n' });
        }
    });

    describe('a download of a task that runs again', () => {
        const notReady = { error: 'Asset not ready' };
        const status = async (node, uuid) => (await (await fetch(`${node.url}/task/${uuid}/info`)).json()).status.code;
        let node, task, file, options, holdBin;

        // A task with one finished run, and an API whose builds can be held
        beforeAll(async () => {
            const preload = path.join(work, label + ' hold.js');
            fs.writeFileSync(preload, HOLD);
            holdBin = bin;
            if (with7z) {
                holdBin = makePath('7z-hold', { python3: Bun.which('python3'), ps: Bun.which('ps') });
                fs.writeFileSync(path.join(holdBin, '7z'), hold7z(sevenZip), { mode: 0o755 });
            }
            options = { runtimeFlags: ['--preload', preload] };
            node = await startApi(holdBin, [], options);
            file = name => path.join(node.cwd, name);
            task = await runTask(node, { outputs: ['cameras.json', 'run.txt'] }, [photo]);
        }, 60000);

        // The engine writes run.txt, then waits for the file "go"
        const steps = run => fs.writeFileSync(path.join(node.engine, 'steps.sh'),
            `echo ${run} > run.txt\nwhile [ ! -e "$engine/go" ]; do kill -0 $PPID || exit 1; sleep 0.05; done\n`);
        const go = () => fs.writeFileSync(path.join(node.engine, 'go'), '');
        const stay = () => fs.rmSync(path.join(node.engine, 'go'), { force: true });
        const answer = async () => (await download(node, task.uuid)).json();
        const ofRun = run => ({ 'cameras.json': 'cameras\n', ...(run ? { 'run.txt': run + '\n' } : {}) });

        test('gives the archive of the last run until the new run builds its own', async () => {
            stay();
            steps('one');
            await restart(node, task.uuid);
            await until(() => fs.existsSync(path.join(task.folder, 'run.txt')));
            expect(await status(node, task.uuid)).toBe(20);
            expect(await results(node, task.uuid)).toEqual(ofRun(null));
            go();
            await finish(node, task.uuid, 40);
            expect(await results(node, task.uuid)).toEqual(ofRun('one'));

            // Also when the new run fails before that
            fs.writeFileSync(path.join(node.engine, 'steps.sh'), 'echo failed > run.txt; exit 1');
            await restart(node, task.uuid, 30);
            expect(await results(node, task.uuid)).toEqual(ofRun('one'));
        });

        test('gives the archive of the last run when the new run is canceled before it builds', async () => {
            go();
            steps('first');
            const other = await runTask(node, { outputs: ['cameras.json', 'run.txt'] }, [photo]);
            stay();
            steps('second');
            await restart(node, other.uuid);
            await until(() => fs.readFileSync(path.join(other.folder, 'run.txt'), 'utf8') === 'second\n');
            await cancel(node, other.uuid);
            await finish(node, other.uuid, 50);
            expect(await results(node, other.uuid)).toEqual(ofRun('first'));
        });

        test('answers "Asset not ready" while the run builds the archive', async () => {
            go();
            steps('two');
            fs.writeFileSync(file('hold'), 'wait');
            await restart(node, task.uuid);
            await until(() => fs.existsSync(file('held')));
            expect(fs.statSync(path.join(task.folder, 'all.zip')).isFile()).toBe(true);
            expect(await status(node, task.uuid)).toBe(20);
            expect(await answer()).toEqual(notReady);

            fs.unlinkSync(file('held'));
            fs.unlinkSync(file('hold'));
            await finish(node, task.uuid, 40);
            expect(await results(node, task.uuid)).toEqual(ofRun('two'));
        });

        test('answers "Asset not ready" after a build that failed, until a build completes', async () => {
            go();
            steps('three');
            fs.writeFileSync(file('hold'), 'fail');
            await restart(node, task.uuid, 30, false);
            expect(fs.existsSync(file('held'))).toBe(true);
            fs.unlinkSync(file('held'));
            fs.unlinkSync(file('hold'));
            fs.writeFileSync(path.join(task.folder, 'all.zip'), 'part');
            expect(await answer()).toEqual(notReady);

            fs.writeFileSync(path.join(node.engine, 'steps.sh'), 'exit 1');
            await restart(node, task.uuid, 30);
            expect(await answer()).toEqual(notReady);

            steps('four');
            await restart(node, task.uuid, 40);
            expect(await results(node, task.uuid)).toEqual(ofRun('four'));
        });

        test('answers "Asset not ready" when the API started again after it stopped during a build', async () => {
            go();
            steps('five');
            fs.writeFileSync(file('hold'), 'wait');
            await restart(node, task.uuid);
            await until(() => fs.existsSync(file('held')));
            node.child.kill('SIGKILL');
            await node.child.exited;
            fs.unlinkSync(file('held'));
            fs.unlinkSync(file('hold'));

            stay();
            steps('six');
            node = await startApi(holdBin, [], { ...options, cwd: node.cwd });
            await until(() => fs.readFileSync(path.join(task.folder, 'run.txt'), 'utf8') === 'six\n');
            expect(fs.existsSync(path.join(task.folder, 'all.zip'))).toBe(true);
            expect(await answer()).toEqual(notReady);
            go();
            await finish(node, task.uuid, 40);
            expect(await results(node, task.uuid)).toEqual(ofRun('six'));
        }, 30000);
    });

    describe('a run that goes on after its cancel', () => {
        const stored = {};
        let hooks = [];
        let holdUpload = false; // The next upload of all.zip waits for release
        let release = null;
        let url, lateBin, options, node;

        beforeAll(async () => {
            const server = http.createServer((req, res) => {
                const chunks = [];
                req.on('data', chunk => chunks.push(chunk));
                req.on('end', async () => {
                    const key = req.url.split('?')[0];
                    const data = Buffer.concat(chunks);
                    if (holdUpload && key.endsWith('/all.zip')) {
                        holdUpload = false;
                        await new Promise(resolve => { release = resolve; });
                    }
                    if (key === '/hook') hooks.push(JSON.parse(data.toString()));
                    else stored[key] = data;
                    res.setHeader('ETag', '"1"');
                    res.end();
                });
            });
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            cleanups.push(() => server.close());
            url = 'http://127.0.0.1:' + server.address().port;

            const preload = path.join(work, label + ' late.js');
            fs.writeFileSync(preload, HOLD + SIGNALS);
            options = { runtimeFlags: ['--preload', preload] };
            lateBin = bin;
            if (with7z) {
                lateBin = makePath('7z-late', { python3: Bun.which('python3'), ps: Bun.which('ps') });
                fs.writeFileSync(path.join(lateBin, '7z'), hold7z(sevenZip), { mode: 0o755 });
            }
            fs.writeFileSync(path.join(lateBin, 'entwine'), ENTWINE, { mode: 0o755 });
        });

        // Each test has its own API, which runs one task at a time, uploads to S3 and calls a webhook
        beforeEach(async () => {
            hooks = [];
            node = await startApi(lateBin, ['--parallel_queue_processing', '1', '--webhook', url + '/hook', '--s3_endpoint', url,
                '--s3_bucket', 'bucket', '--s3_force_path_style', '--s3_access_key', 'fake-for-tests-1', '--s3_secret_key', 'fake-for-tests-2'], options);

            // The engine takes the name of its run from the file "next" and ignores the signal of a
            // cancel. It ends when the file "end-<name>" is there, with the exit code in it, or when
            // the API is gone. While the file "talk" is there, it prints.
            fs.writeFileSync(file('work.sh'), [
                'PATH=/usr/bin:/bin', 'trap "" TERM', 'echo "run $run starts"',
                'echo $$ > "$engine/pid.tmp"', 'mv "$engine/pid.tmp" "$engine/pid-$run"',
                'while [ ! -e "$engine/end-$run" ]; do',
                '    kill -0 $api || exit 1', '    [ -e "$engine/talk" ] && echo "run $run works"', '    sleep 0.05',
                'done',
                'echo "run $run ends"', 'exit $(cat "$engine/end-$run")'
            ].join('\n'));
            engineRuns('. "$engine/work.sh"');
        }, 30000);

        // No process of a test outlives it
        afterEach(async () => {
            node.child.kill('SIGKILL');
            await node.child.exited;
            const pids = fs.readdirSync(node.engine).filter(name => name.startsWith('pid-')).map(name => name.slice(4));
            await until(() => !pids.some(alive));
        });

        const file = name => path.join(node.engine, name);
        const engineRuns = command => fs.writeFileSync(file('steps.sh'),
            ['run=$(cat "$engine/next")', 'api=$PPID', 'echo "$run" > run.txt', command].join('\n'));
        // The shell of the engine ends at the signal. The work goes on in a session of its own and holds the output.
        const outlives = 'export run api engine; setsid /bin/sh "$engine/work.sh" & wait';
        // The same, without the environment of the engine
        const escapes = 'setsid env -i run="$run" api=$api engine="$engine" /bin/sh "$engine/work.sh" & wait';
        const next = run => fs.writeFileSync(file('next'), run);
        const pidOf = run => fs.readFileSync(file('pid-' + run), 'utf8').trim();
        const alive = run => fs.existsSync('/proc/' + pidOf(run));
        const waits = 'Waiting for the engine of the last run to end\n';
        const codes = task => hooks.filter(hook => hook.uuid === task.uuid).map(hook => hook.status.code);
        const started = run => until(() => fs.existsSync(file('pid-' + run)));
        const create = fields => createTask(node, { outputs: ['run.txt'], ...fields }, [photo]);
        const look = async task => (await fetch(`${node.url}/task/${task.uuid}/info?with_output=0`)).json();
        // A new task has the status of a running one until it is in the queue
        const queued = task => until(async () => (await look(task)).status.code === 10);

        // Ends the engine of a run and waits until its process is gone
        const end = async (run, code = 0) => {
            fs.writeFileSync(file('end.tmp'), String(code));
            fs.renameSync(file('end.tmp'), file('end-' + run));
            await until(() => !alive(run));
        };

        // The task keeps this status, and its output has the lines of these engine runs only
        const stays = async (task, code, lines) => {
            for (let i = 0; i < 20; i++) {
                const info = await look(task);
                expect(info.status).toEqual({ code });
                expect(info.output.filter(line => /^run |^Waiting|^Compressing|^Done/.test(line))).toEqual(lines);
                if (code !== 50) expect(info.progress).toBeLessThan(90);
                await Bun.sleep(20);
            }
        };

        // The task completes with the results of this run, and the webhook hears of it once.
        // before has the lines and the codes that come first
        const completes = async (task, run, before = { lines: [], codes: [] }) => {
            const { info, output } = await finish(node, task.uuid, 40);
            expect(info.progress).toBe(100);
            expect(output.filter(line => /^run |^Waiting|^Compressing|^Done/.test(line)))
                .toEqual([...before.lines, `run ${run} starts`, `run ${run} ends`, 'Compressing all.zip\n', 'Done uploading to S3!']);
            expect(await results(node, task.uuid)).toEqual({ 'run.txt': run + '\n' });
            expect(readZip(stored[`/bucket/${task.uuid}/all.zip`])).toEqual({ 'run.txt': run + '\n' });
            await until(() => codes(task).length > before.codes.length);
            expect(codes(task)).toEqual([...before.codes, 40]);
        };

        test.each([0, 1])('ends its engine with code %d and changes nothing', async code => {
            next('old');
            const task = await create();
            await started('old');
            await cancel(node, task.uuid);
            next('new');
            await restart(node, task.uuid);
            const second = await create();
            await queued(second);

            // The new engine does not start beside the old one
            await stays(task, 20, [waits]);
            expect(fs.existsSync(file('pid-new'))).toBe(false);

            await end('old', code);
            await started('new');
            await stays(task, 20, [waits, 'run new starts']);
            await stays(second, 10, []);

            next('second');
            await end('new');
            await completes(task, 'new', { lines: [waits], codes: [] });
            await started('second');
            await end('second');
            await completes(second, 'second');
        }, 30000);

        test.each([0, 1])('ends its engine with code %d while the task waits in the queue', async code => {
            next('old');
            const task = await create();
            await started('old');
            const second = await create();
            await queued(second);

            // The cancel gives the place in the queue to the second task
            next('second');
            await cancel(node, task.uuid);
            await started('second');
            await restart(node, task.uuid);
            await end('old', code);
            await stays(task, 10, []);
            await stays(second, 20, ['run second starts']);

            next('new');
            await end('second');
            await completes(second, 'second');
            await started('new');
            await end('new');
            await completes(task, 'new');
        }, 30000);

        test.each([
            ['before the engine of the new run ends', false],
            ['after the engine of the new run ends', true]
        ])('ends its build of all.zip %s and changes nothing', async (when, overtaken) => {
            const hold = path.join(node.cwd, 'hold');
            fs.writeFileSync(hold, 'wait');
            next('old');
            const task = await create();
            await started('old');
            await end('old');
            await until(() => fs.existsSync(path.join(node.cwd, 'held')));
            await cancel(node, task.uuid);
            next('new');
            await restart(node, task.uuid);
            await started('new');

            if (overtaken) {
                // The new run does not build its archive beside the old build
                await end('new');
                await stays(task, 20, ['run new starts', 'run new ends']);
                fs.unlinkSync(hold);
            } else {
                fs.unlinkSync(hold);
                await stays(task, 20, ['run new starts']);
                expect(await (await download(node, task.uuid)).json()).toEqual({ error: 'Asset not ready' });
                await end('new');
            }
            await completes(task, 'new');
        }, 30000);

        test('ends its upload to S3 and changes nothing', async () => {
            release = null;
            holdUpload = true;
            next('old');
            const task = await create();
            await started('old');
            await end('old');
            await until(() => release);
            await cancel(node, task.uuid);
            next('new');
            await restart(node, task.uuid);
            await started('new');
            await end('new');
            await stays(task, 20, ['run new starts', 'run new ends']);
            release();
            await completes(task, 'new');
        }, 30000);

        test('ends as a canceled run when the task does not run again', async () => {
            next('old');
            const task = await create();
            await started('old');
            await cancel(node, task.uuid);
            await end('old');
            await until(() => hooks.length > 0);
            expect(hooks.map(hook => [hook.uuid, hook.status.code])).toEqual([[task.uuid, 50]]);
            const { output } = await finish(node, task.uuid, 50);
            expect(output.filter(line => line.startsWith('run '))).toEqual(['run old starts', 'run old ends']);
        });

        // The run ends as one that is canceled while its engine runs: the task stays canceled,
        // and the webhook hears of it once
        const endsCanceled = async (task, lines) => {
            await until(() => codes(task).length > 0);
            await stays(task, 50, lines);
            expect(codes(task)).toEqual([50]);
        };
        const notReady = { error: 'Asset not ready' };
        const upload = task => stored[`/bucket/${task.uuid}/all.zip`];

        test('starts no other step after a cancel during the postprocessing script', async () => {
            write(path.join(node.cwd, 'odm_georeferencing', 'odm_georeferenced_model.laz'), '');
            next('old');
            const task = await create({ skipPostProcessing: 'false' });
            await started('old');
            await end('old');
            await started('script');
            await cancel(node, task.uuid);
            await endsCanceled(task, ['run old starts', 'run old ends']);
            expect(await (await download(node, task.uuid)).json()).toEqual(notReady);
            expect(upload(task)).toBeUndefined();
        }, 30000);

        test('starts no other step after a cancel during the build of all.zip', async () => {
            const hold = path.join(node.cwd, 'hold');
            fs.writeFileSync(hold, 'wait');
            next('old');
            const task = await create();
            await started('old');
            const second = await create();
            await queued(second);
            const third = await create();
            await queued(third);
            next('second');
            await end('old');
            await until(() => fs.existsSync(path.join(node.cwd, 'held')));

            // The cancel gives the place in the queue to the second task, and the end of the build gives none
            await cancel(node, task.uuid);
            await started('second');
            expect(await (await download(node, task.uuid)).json()).toEqual(notReady);
            fs.unlinkSync(hold);
            await endsCanceled(task, ['run old starts', 'run old ends', 'Compressing all.zip\n']);
            expect(await (await download(node, task.uuid)).json()).toEqual(notReady);
            expect(upload(task)).toBeUndefined();
            await stays(third, 10, []);

            next('third');
            await end('second');
            await completes(second, 'second');
            await started('third');
            await end('third');
            await completes(third, 'third');
        }, 30000);

        test('stays canceled after a cancel during the upload to S3, and keeps the archive it built', async () => {
            release = null;
            holdUpload = true;
            next('old');
            const task = await create();
            await started('old');
            await end('old');
            await until(() => release);
            await cancel(node, task.uuid);
            expect(await results(node, task.uuid)).toEqual({ 'run.txt': 'old\n' });
            release();
            await endsCanceled(task, ['run old starts', 'run old ends', 'Compressing all.zip\n', 'Done uploading to S3!']);
            expect(await results(node, task.uuid)).toEqual({ 'run.txt': 'old\n' });

            next('new');
            await restart(node, task.uuid);
            await started('new');
            await end('new');
            await completes(task, 'new', { lines: [], codes: [50] });
        }, 30000);

        // Starts a task, cancels it and starts it again
        const again = async () => {
            next('old');
            const task = await create();
            await started('old');
            await cancel(node, task.uuid);
            next('new');
            await restart(node, task.uuid);
            return task;
        };

        test('holds the new engine back while a process outlives the shell of the engine', async () => {
            engineRuns('echo $$ > "$engine/pid-shell-$run"; ' + outlives);
            const task = await again();
            await until(() => !alive('shell-old'));
            await stays(task, 20, [waits]);
            expect(alive('old')).toBe(true);
            expect(fs.existsSync(file('pid-new'))).toBe(false);

            await end('old');
            await started('new');
            await end('new');
            await completes(task, 'new', { lines: [waits], codes: [] });
        }, 30000);

        test('starts no engine when the new run is canceled while it waits', async () => {
            const task = await again();
            await stays(task, 20, [waits]);
            await cancel(node, task.uuid);
            await end('old');
            await until(() => codes(task).length > 0);
            await stays(task, 50, [waits]);
            expect(codes(task)).toEqual([50]);
            expect(fs.existsSync(file('pid-new'))).toBe(false);
        }, 30000);

        test('gets the signal of its cancel only while it runs', async () => {
            next('one');
            const task = await create();
            await started('one');
            await end('one');
            await finish(node, task.uuid, 40);
            next('two');
            await restart(node, task.uuid);
            await started('two');
            await cancel(node, task.uuid);

            const signaled = () => {
                try { return fs.readFileSync(path.join(node.cwd, 'signals'), 'utf8').split('\n'); } catch (e) { return []; }
            };
            await until(() => signaled().includes(pidOf('two')));
            await end('two');
            expect(signaled()).not.toContain(pidOf('one'));
        }, 30000);

        // These do not depend on the tool that packs all.zip
        if (!with7z) describe('and does not end', () => {
            let normal;
            beforeAll(() => {
                normal = options;
                const preload = path.join(work, 'short limits.js');
                fs.writeFileSync(preload, SHORT);
                options = { runtimeFlags: [...options.runtimeFlags, '--preload', preload] };
            });
            afterAll(() => { options = normal; });

            test.each([
                ['ignores the signal', '. "$engine/work.sh"'],
                ['outlives its shell', outlives]
            ])('is ended by force when it %s', async (what, command) => {
                engineRuns(command);
                const before = performance.now();
                const task = await again();
                await started('new');
                expect(alive('old')).toBe(false);
                expect(performance.now() - before).toBeGreaterThan(LIMITS.silence);
                await end('new');
                await completes(task, 'new', { lines: [waits], codes: [] });
            }, 30000);

            test('is ended by force later when it goes on printing', async () => {
                fs.writeFileSync(file('talk'), '');
                next('old');
                const task = await create();
                await started('old');
                const before = performance.now();
                await cancel(node, task.uuid);
                next('new');
                await restart(node, task.uuid);
                await started('new');
                expect(alive('old')).toBe(false);
                expect(performance.now() - before).toBeGreaterThan(LIMITS.total);
                fs.unlinkSync(file('talk'));
                await end('new');
                const { output } = await finish(node, task.uuid, 40);
                expect(output.filter(line => line.startsWith('run old'))).toEqual([]);
            }, 30000);

            test('is ended by force when the task does not run again', async () => {
                next('old');
                const task = await create();
                await started('old');
                await cancel(node, task.uuid);
                await until(() => !alive('old'));
                await until(() => codes(task).length > 0);
                expect(codes(task)).toEqual([50]);
                await finish(node, task.uuid, 50);
            }, 30000);

            test('is ended by force when the task is removed', async () => {
                const task = await again();
                await stays(task, 20, [waits]);
                const res = await fetch(node.url + '/task/remove', { method: 'POST', body: new URLSearchParams({ uuid: task.uuid }) });
                expect(await res.json()).toEqual({ success: true });
                expect(fs.existsSync(task.folder)).toBe(false);
                await until(() => !alive('old'));
                await until(() => codes(task).length > 0);
                expect(fs.existsSync(file('pid-new'))).toBe(false);
                expect(fs.existsSync(task.folder)).toBe(false);
                expect((await look(task)).error).toEqual(expect.any(String));

                // The place in the queue is free
                next('other');
                const other = await create();
                await started('other');
                await end('other');
                await completes(other, 'other');
            }, 30000);

            test('fails the new run when it is still there after that, until it has ended', async () => {
                engineRuns(escapes);
                const task = await again();
                const { info } = await finish(node, task.uuid, 30);
                expect(info.status.errorMessage).toBe('Could not start process (the engine of the last run does not end)');
                expect(alive('old')).toBe(true); // Without the mark it could be any program
                expect(fs.existsSync(file('pid-new'))).toBe(false);

                await restart(node, task.uuid);
                await stays(task, 20, [waits]);
                await end('old');
                await started('new');
                await end('new');
                await completes(task, 'new', { lines: [waits], codes: [30] });
            }, 30000);
        });
    });

    test('a download that ends early leaves no file open', async () => {
        const task = await runTask(api, { outputs: ['cameras.json'] }, [photo]);
        const archive = path.join(task.folder, 'all.zip');
        fs.truncateSync(archive, 100 * 1024 * 1024); // More than a connection holds
        const open = () => {
            const folder = `/proc/${api.child.pid}/fd`;
            return fs.readdirSync(folder).filter(fd => {
                try { return fs.readlinkSync(path.join(folder, fd)) === archive; } catch (e) { return false; }
            }).length;
        };

        const { port } = new URL(api.url);
        const socket = net.connect(port, '127.0.0.1');
        await new Promise((resolve, reject) => {
            socket.on('error', reject);
            socket.once('data', () => { socket.pause(); resolve(); });
            socket.write(`GET /task/${task.uuid}/download/all.zip HTTP/1.1\r\nHost: localhost\r\n\r\n`);
        });
        expect(open()).toBe(1);
        socket.destroy();
        await until(() => open() === 0);

        // A whole download too: the file closes shortly after the last byte
        expect((await (await download(api, task.uuid)).arrayBuffer()).byteLength).toBe(100 * 1024 * 1024);
        await until(() => open() === 0);
    });

    test('S3 and the webhook get files of the task', async () => {
        const stored = {};
        const hooks = [];
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                if (req.url === '/hook') hooks.push(JSON.parse(Buffer.concat(chunks).toString()));
                else stored[decodeURIComponent(req.url.split('?')[0])] = Buffer.concat(chunks);
                res.setHeader('ETag', '"1"');
                res.end();
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => server.close());
        const url = 'http://127.0.0.1:' + server.address().port;

        const node = await startApi(bin, ['--s3_endpoint', url, '--s3_bucket', 'bucket', '--s3_force_path_style', '--s3_upload_everything',
            '--s3_access_key', 'fake-for-tests-1', '--s3_secret_key', 'fake-for-tests-2', '--webhook', url + '/hook']);
        const folder = '{odm_report,..}'; // A name, not a pattern
        fs.writeFileSync(path.join(node.engine, 'steps.sh'), [
            `mkdir "${folder}"`, `echo named > "${folder}/file.txt"`,
            `ln -s "${elsewhere}" odm_report/file.txt`, `ln -s "${elsewhere}" log.json`, 'ln -s ../cameras.json odm_report/cameras.json',
            `rm images.json`, `ln -s "${path.join(work, 'images.json')}" images.json`
        ].join('\n'));
        write(path.join(work, 'images.json'), '["not of the task"]');

        const task = await runTask(node, { outputs: ['odm_report', 'log.json', 'images.json', folder] }, [photo]);
        const prefix = `/bucket/${task.uuid}/`;
        const files = Object.keys(stored).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)).sort();
        expect(files).toEqual(['all.zip', 'odm_report/cameras.json', 'odm_report/stats.json', folder + '/file.txt'].sort());
        expect(stored[prefix + 'odm_report/stats.json'].toString()).toContain('stats');
        expect(stored[prefix + 'odm_report/cameras.json'].toString()).toContain('cameras');

        // A run that does not start still calls the webhook
        fs.symlinkSync(path.join(work, 'images.json'), path.join(task.folder, 'images.json'));
        await restart(node, task.uuid, 30);
        for (let i = 0; i < 100 && hooks.length < 2; i++) await Bun.sleep(50);
        expect(hooks.map(hook => [hook.status.code, hook.images])).toEqual([[40, []], [30, []]]);
    }, 60000);
});

// The engine contacts only the addresses of --sm-cluster that this variable lists, so it is
// for the operator of the node to set and not for who creates a task
describe('AIDM_ALLOWED_CLUSTER_HOSTS', () => {
    const name = 'AIDM_ALLOWED_CLUSTER_HOSTS';
    const hosts = 'node.example.com:3000,https://other.example.com';
    const seen = output => output.filter(line => line.startsWith('hosts: '));
    let bin;

    beforeAll(() => {
        bin = makePath('cluster', { python3: Bun.which('python3'), ps: Bun.which('ps'), unzip: Bun.which('unzip') });
    });

    async function start(value) {
        const api = await startApi(bin, [], { env: { [name]: value } });
        write(path.join(api.engine, 'steps.sh'), `echo "hosts: \${${name}-not set}"\n[ ! -e ../../engine/hold ] || sleep 60\n`);
        return api;
    }

    test('reaches the engine at every start', async () => {
        const api = await start(hosts);
        const task = await runTask(api, {}, [photo]);
        expect(seen(task.output)).toEqual(['hosts: ' + hosts]);
        expect(seen((await restart(api, task.uuid, 40)).output)).toEqual(['hosts: ' + hosts]);

        // A task that was stopped while its engine ran
        write(path.join(api.engine, 'hold'), '');
        await restart(api, task.uuid);
        await until(async () => seen(await (await fetch(`${api.url}/task/${task.uuid}/output`)).json()).length > 0);
        await cancel(api, task.uuid);
        fs.unlinkSync(path.join(api.engine, 'hold'));
        expect(seen((await restart(api, task.uuid, 40)).output)).toEqual(['hosts: ' + hosts]);
    }, 60000);

    test('no task and no request can set or change it', async () => {
        const other = 'changed.example.com:3000';
        const options = [name, '--' + name, 'env', name + '=' + other].map(name => ({ name, value: other }));
        for (const [value, expected] of [[hosts, hosts], [undefined, 'not set']]) {
            const api = await start(value);
            const task = await runTask(api, { [name]: other, env: { [name]: other }, options }, [photo]);
            expect(seen(task.output)).toEqual(['hosts: ' + expected]);
            expect(task.output.join('\n')).not.toContain(other);

            const res = await fetch(api.url + '/task/restart?' + new URLSearchParams({ [name]: other }), {
                method: 'POST', headers: { 'Content-Type': 'application/json', [name]: other },
                body: JSON.stringify({ uuid: task.uuid, options, [name]: other, env: { [name]: other } })
            });
            expect(await res.json()).toEqual({ success: true });
            const again = await finish(api, task.uuid, 40);
            expect(seen(again.output)).toEqual(['hosts: ' + expected]);
            expect(again.output.join('\n')).not.toContain(other);
        }
    }, 60000);
});

describe('names', () => {
    const { seedName, imageName, localName } = require('../../libs/taskArchive');

    test('Windows gets names it can store', () => {
        const name = 'images/a:b<c>|"?*.jpg';
        expect(localName(name, 'linux')).toBe(name);
        expect(localName(name, 'win32')).toBe('images/a_b_c_____.jpg');
        expect(localName('images/dots. .', 'win32')).toBe('images/dots___');
        expect(localName('NUL.txt', 'win32')).toBe('_NUL.txt');
        expect(localName('nullable.txt', 'win32')).toBe('nullable.txt');
    });

    test.each(['', 'images', 'images/', 'images/.', 'images/..', 'images/a/b', 'images/a\0', 'Images/a.jpg', './images/a.jpg', 'opensfm/exif/../x', 'opensfm/tracks.csv.bak'])(
        'a seed does not hold %j', name => expect(seedName(name)).toBeNull());

    test.each(['', 'a/', '..', 'a/..', 'a\0.jpg'])('an archive of images does not hold %j', name => expect(imageName(name)).toBeNull());
});
