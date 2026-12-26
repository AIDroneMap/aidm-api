/*
NodeODX App and REST API to access ODX.
Copyright (C) 2026 NodeODX Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/
"use strict";
const crypto = require('crypto');
const fs = require('fs');
const kill = require('tree-kill');

// How long an engine may take to end, in milliseconds. A canceled split job
// first removes its parts from other machines and prints a line for each, so
// an engine that prints is still at work. The tests shorten these.
const limits = {
    silence: 60 * 1000, // Since the cancel, or since the last output after it
    total: 10 * 60 * 1000, // Since the cancel
    forced: 10 * 1000 // Since the forced end
};

const MARK = "AIDM_ENGINE_MARK";
const hasProc = fs.existsSync("/proc/self/environ");

// Follows one process of the engine from its start until it has ended, and
// ends it by force when that takes too long. The engine has ended when its
// output is closed: run.sh can end long before the Python that it started,
// and that Python holds the output.
//
// A forced end reaches every process that carries the mark of this engine in
// its environment, which each process passes on to those it starts. This needs
// /proc. Without it, as on macOS and Windows, a forced end reaches what the
// process tree holds below the first process, and nothing once that one has
// ended: its pid may belong to another program by then.
class EngineProcess{
    // child is the first process, mark the part of its environment that newMark made, if any,
    // and logger gets the warnings
    constructor(child, mark, logger){
        this.child = child;
        this.logger = logger;
        this.mark = hasProc && mark;
        this.running = child.pid !== undefined; // The first process
        this.closed = !this.running; // The engine as a whole
        this.stopped = false;
        this.stopping = null; // The times of an end that the limits apply to
        this.waiting = [];

        const output = () => {
            if (this.stopping) this.stopping.lastOutput = performance.now();
        };
        child.stdout.on('data', output);
        child.stderr.on('data', output);
        child.on('exit', () => { this.running = false; });
        child.on('close', () => {
            this.running = false;
            this.closed = true;
            this.settle();
        });
    }

    // A variable for the environment of an engine that no other process has.
    // It names the processes to kill, so it is never logged.
    static newMark(){
        return { [MARK]: crypto.randomUUID() };
    }

    // Asks the engine to end, once, and starts the limits
    stop(){
        if (this.running && !this.stopped) this.killTree('SIGTERM');
        this.stopped = true;
        this.limit();
    }

    // Calls cb() when the engine has ended, or cb(err) when it is still there after a forced end
    waitForEnd(cb){
        if (this.closed) return cb();
        this.waiting.push(cb);
        this.limit();
    }

    limit(){
        if (this.closed || this.stopping) return;
        const now = performance.now();
        this.stopping = { since: now, lastOutput: now, forcedAt: null };
        this.check();
    }

    check(){
        const { since, lastOutput, forcedAt } = this.stopping;
        const now = performance.now();
        if (forcedAt === null){
            const left = Math.min(lastOutput + limits.silence, since + limits.total) - now;
            if (left > 0) return this.checkIn(left);

            this.logger.warn("The engine of a canceled or earlier run does not end, ending it by force");
            this.stopping.forcedAt = now;
            if (!this.mark && this.running) this.killTree('SIGKILL');
        }else if (now - forcedAt >= limits.forced){
            this.logger.warn("The engine is still there after a forced end");
            return this.settle(new Error("the engine of the last run does not end"));
        }

        // Again until the end: a process may have started another one meanwhile
        if (this.mark) this.killMarked();
        this.checkIn(Math.min(1000, limits.forced));
    }

    checkIn(ms){
        this.timer = setTimeout(() => this.check(), ms);
    }

    settle(err){
        clearTimeout(this.timer);
        this.stopping = null; // The next stop or wait starts the limits again
        this.waiting.splice(0).forEach(cb => cb(err));
    }

    // On Windows both signals are the forced end of taskkill
    killTree(signal){
        kill(this.child.pid, signal, err => {
            if (err) this.logger.warn(`Could not send ${signal} to the engine: ${err.message}`);
        });
    }

    killMarked(){
        const entry = Buffer.from(`\0${MARK}=${this.mark[MARK]}\0`);
        for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))){
            try{
                // Read right before the signal, because a pid can be given out again
                const environment = fs.readFileSync(`/proc/${pid}/environ`);
                if (Buffer.concat([Buffer.from('\0'), environment, Buffer.from('\0')]).includes(entry)){
                    process.kill(parseInt(pid), 'SIGKILL');
                }
            }catch(err){
                // It has ended, or belongs to another user
            }
        }
    }
}

module.exports = EngineProcess;
module.exports.limits = limits;
