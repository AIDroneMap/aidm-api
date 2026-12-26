// The end of an engine without a mark, as on macOS and Windows, where no /proc
// tells which processes belong to it. tests/unit/task-files.test.js covers the
// rest through the task API.
const { test, expect, beforeAll, afterAll } = require('bun:test');
const { spawn } = require('child_process');
const EngineProcess = require('../../libs/EngineProcess');

const normal = { ...EngineProcess.limits };
beforeAll(() => { Object.assign(EngineProcess.limits, { silence: 300, total: 2000, forced: 300 }); });
afterAll(() => { Object.assign(EngineProcess.limits, normal); });

const start = script => new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', script]);
    const engine = new EngineProcess(child, null, { warn() {} });
    child.stdout.once('data', data => resolve({ engine, child, pid: parseInt(data) }));
});
const end = engine => new Promise(resolve => engine.waitForEnd(resolve));

test('a forced end reaches the process tree while the first process runs', async () => {
    const { engine, child } = await start('trap "" TERM; echo $$; while :; do sleep 0.05; done');
    engine.stop();
    expect(await end(engine)).toBeUndefined();
    expect(child.signalCode).toBe('SIGKILL');
});

test('a forced end reaches nothing once the first process has ended', async () => {
    const { engine, child, pid } = await start(
        '(trap "" TERM; i=0; while [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done) & echo $!; wait');
    try {
        engine.stop();
        expect((await end(engine)).message).toBe('the engine of the last run does not end');
        expect(child.signalCode).toBe('SIGTERM');
        expect(process.kill(pid, 0)).toBe(true);
    } finally {
        process.kill(pid, 'SIGKILL');
    }

    // It has ended now, and the next wait sees that
    expect(await end(engine)).toBeUndefined();
});
