// Checks how libs/odmRunner.js starts the engine. The platform, the process
// functions and the config are replaced, so the Windows case runs on any
// machine and no engine starts.
const { test, expect } = require('bun:test');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');

const root = path.join(__dirname, '..', '..');
// The API's working folder on Windows, against which a relative --odx_path resolves
const apiFolder = 'C:\\AIDM package';
const engine = 'C:\\AIDM package\\engine';
// The folder of the executable and its resource files, apart from the working folder
const installFolder = 'D:\\Program Files\\AIDM API';
const logger = { info() {}, warn() {}, debug() {}, error() {} };

// Output of "set" after win32env.bat, as cmd.exe /u writes it: UTF-16LE,
// one cmd.exe folder line per drive, and values that hold "=" or non-ASCII.
const setOutput = [
    '=C:=C:\\AIDM package\\engine',
    'GDAL_DATA=C:\\AIDM package\\engine\\SuperBuild\\install\\share\\gdal',
    'ODM_NONINTERACTIVE=1',
    'Path=C:\\AIDM package\\engine\\python;C:\\Windows\\System32',
    'PROJECT_NOTE=a=b',
    'USERPROFILE=C:\\Users\\Zoë',
    ''
].join('\r\n');

function fakeChild() {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
}

// path.win32.resolve on a non-Windows machine resolves against a POSIX
// working folder, so the Windows case resolves against apiFolder instead.
const win32Path = Object.assign({}, path.win32, {
    resolve: (...parts) => path.win32.resolve(apiFolder, ...parts)
});

// env replaces the environment of the API, and win32env.bat then reports what it got
function loadRunner({ platform, setStatus = 0, odxPath, env }) {
    const calls = { spawn: [], spawnSync: [] };
    const childProcess = {
        spawn(file, args, options) {
            const child = fakeChild();
            calls.spawn.push({ file, args, options, child });
            return child;
        },
        spawnSync(file, args, options) {
            calls.spawnSync.push({ file, args, options });
            const output = env ? Object.entries(options.env).map(([name, value]) => `${name}=${value}\r\n`).join('') : setOutput;
            return { status: setStatus, stdout: Buffer.from(output, 'utf16le'), stderr: Buffer.alloc(0) };
        }
    };
    const overrides = {
        child_process: childProcess,
        os: { platform: () => platform },
        path: platform === 'win32' ? win32Path : path.posix,
        '../config.js': { odx_path: odxPath || (platform === 'win32' ? engine : '/code'), test: false },
        './logger': logger
    };
    if (platform === 'win32') overrides['./appRoot'] = { resolve: (...parts) => path.win32.join(installFolder, ...parts) };
    const filename = path.join(root, 'libs', 'odmRunner.js');
    const originalRequire = createRequire(filename);
    const context = vm.createContext({
        module: { exports: {} },
        require: name => Object.hasOwn(overrides, name) ? overrides[name] : originalRequire(name),
        process: env ? { env, nextTick: process.nextTick } : process
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return { runner: context.module.exports, calls };
}

// Option values a task can carry that cmd.exe would read as syntax.
const hostile = {
    'project-path': 'C:\\data dir',
    'crop': '3" & calc.exe & "',
    'feature-type': '%PATH%',
    'mesh-size': 'a|b^c>out.txt',
    'dsm': true,
    'pc-ept': false
};

test('on Windows the engine starts as python.exe run.py, never as run.bat or through a shell', () => {
    const { runner, calls } = loadRunner({ platform: 'win32' });
    const started = runner.run(hostile, 'task-uuid', () => {}, () => {});

    expect(calls.spawn).toHaveLength(1);
    const { file, args, options } = calls.spawn[0];
    expect(file).toBe(`${engine}\\python\\python.exe`);
    expect(args).toEqual([
        '-X', 'utf8', `${engine}\\run.py`,
        '--project-path', 'C:\\data dir',
        '--crop', '3" & calc.exe & "',
        '--feature-type', '%PATH%',
        '--mesh-size', 'a|b^c>out.txt',
        '--dsm',
        'task-uuid'
    ]);
    expect(options.shell).toBeFalsy();
    expect(options.cwd).toBe(engine);
    expect(started.child).toBe(calls.spawn[0].child);
});

test('on Windows the win32env.bat environment loads with no task option on the cmd.exe line', () => {
    const { runner, calls } = loadRunner({ platform: 'win32' });
    runner.run(hostile, 'task-uuid', () => {}, () => {});

    expect(calls.spawnSync).toHaveLength(1);
    const { file, args, options } = calls.spawnSync[0];
    expect(file).toBe('cmd.exe');
    expect(args).toEqual(['/d', '/u', '/s', '/c', `"call "${engine}\\win32env.bat" >nul && set"`]);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(options.shell).toBeFalsy();
    expect(options.env.ODM_NONINTERACTIVE).toBe(1);

    const line = args.join(' ');
    for (const value of ['calc.exe', '%PATH%', 'a|b', 'task-uuid', 'data dir']) {
        expect(line).not.toContain(value);
    }
});

test('on Windows the engine gets exactly the environment win32env.bat reported', () => {
    const { runner, calls } = loadRunner({ platform: 'win32' });
    runner.run(hostile, 'task-uuid', () => {}, () => {});

    expect({ ...calls.spawn[0].options.env }).toEqual({
        GDAL_DATA: 'C:\\AIDM package\\engine\\SuperBuild\\install\\share\\gdal',
        ODM_NONINTERACTIVE: '1',
        Path: 'C:\\AIDM package\\engine\\python;C:\\Windows\\System32',
        PROJECT_NOTE: 'a=b',
        USERPROFILE: 'C:\\Users\\Zoë'
    });
});

test('AIDM_ALLOWED_CLUSTER_HOSTS goes from the environment of the API to the engine at each start', () => {
    const hosts = 'node.example.com:3000,https://other.example.com';
    const options = { ...hostile, 'AIDM_ALLOWED_CLUSTER_HOSTS': 'changed.example.com', 'sm-cluster': 'http://changed.example.com:3000' };
    for (const platform of ['win32', 'linux', 'darwin']) {
        for (const env of [{ AIDM_ALLOWED_CLUSTER_HOSTS: hosts }, {}]) {
            const { runner, calls } = loadRunner({ platform, env });
            runner.run(options, 'task-uuid', () => {}, () => {});
            runner.run(options, 'task-uuid', () => {}, () => {});

            expect(calls.spawn).toHaveLength(2);
            for (const { options: { env: given } } of [...calls.spawn, ...calls.spawnSync]) {
                expect(given.AIDM_ALLOWED_CLUSTER_HOSTS).toBe(env.AIDM_ALLOWED_CLUSTER_HOSTS);
            }
        }
    }
});

test('on Windows a relative --odx_path resolves against the API working folder', () => {
    const { runner, calls } = loadRunner({ platform: 'win32', odxPath: 'engine' });
    runner.run(hostile, 'task-uuid', () => {}, () => {});

    expect(calls.spawnSync[0].options.cwd).toBe(engine);
    expect(calls.spawnSync[0].args[4]).toBe(`"call "${engine}\\win32env.bat" >nul && set"`);
    const { file, args, options } = calls.spawn[0];
    expect(file).toBe(`${engine}\\python\\python.exe`);
    expect(args.slice(0, 3)).toEqual(['-X', 'utf8', `${engine}\\run.py`]);
    expect(options.cwd).toBe(engine);
});

test('on Windows the option lookup starts the helper of the install folder from another working folder', () => {
    const { runner, calls } = loadRunner({ platform: 'win32' });
    runner.getJsonOptions(() => {});

    expect(calls.spawn).toHaveLength(1);
    const { file, args, options } = calls.spawn[0];
    // With a shell, the file and the arguments become one command line, joined by spaces
    expect(options.shell).toBe(true);
    expect([file, ...args].join(' ')).toBe(
        `"${installFolder}\\helpers\\odm_python.bat" "${installFolder}\\helpers\\odmOptionsToJson.py" --project-path "${engine}" bogusname`);
    // The helper stays in the working folder of the API
    expect(options.cwd).toBeUndefined();
    expect(options.env.ODX_PATH).toBe(engine);
});

test('on Windows the engine output streams and its exit code reaches the caller', () => {
    const { runner, calls } = loadRunner({ platform: 'win32' });
    const output = [];
    const results = [];
    runner.run(hostile, 'task-uuid', (...result) => results.push(result), line => output.push(line));

    const child = calls.spawn[0].child;
    child.stdout.emit('data', Buffer.from('stdout line'));
    child.stderr.emit('data', Buffer.from('stderr line'));
    child.emit('exit', 3, null);

    expect(output).toEqual(['stdout line', 'stderr line']);
    expect(results).toEqual([[null, 3, null]]);
});

test('on Windows a failed win32env.bat fails the start and runs no engine', async () => {
    const { runner, calls } = loadRunner({ platform: 'win32', setStatus: 1 });
    const results = [];
    const child = runner.run(hostile, 'task-uuid', (...result) => results.push(result), () => {});
    await new Promise(resolve => process.nextTick(resolve));

    expect(child).toBeUndefined();
    expect(calls.spawn).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0][0].message).toBe(`${engine}\\win32env.bat exited with code 1`);
});

test('on Linux and macOS the engine still starts as run.sh with the task options', () => {
    for (const platform of ['linux', 'darwin']) {
        const { runner, calls } = loadRunner({ platform });
        runner.run(hostile, 'task-uuid', () => {}, () => {});

        expect(calls.spawnSync).toHaveLength(0);
        expect(calls.spawn).toHaveLength(1);
        const { file, args, options } = calls.spawn[0];
        expect(file).toBe('/code/run.sh');
        expect(args).toEqual([
            '--project-path', 'C:\\data dir',
            '--crop', '3" & calc.exe & "',
            '--feature-type', '%PATH%',
            '--mesh-size', 'a|b^c>out.txt',
            '--dsm',
            'task-uuid'
        ]);
        expect(options.shell).toBeFalsy();
        expect(options.cwd).toBe('/code');
        expect(options.env.ODM_NONINTERACTIVE).toBe(1);
    }
});
