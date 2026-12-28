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
let fs = require('fs');
let os = require('os');
let path = require('path');
let assert = require('assert');
let { spawn, spawnSync } = require('child_process');
let appRoot = require('./appRoot');
let config = require('../config.js');
let logger = require('./logger');
let EngineProcess = require('./EngineProcess');
let utils = require('./utils');

// Returns the engine folder, config.odx_path, as an absolute path. A relative
// --odx_path is relative to the API's working folder, and the engine starts
// with the engine folder as its working folder, so every path built for the
// engine must be absolute.
function enginePath(){
    return path.resolve(config.odx_path);
}

// Returns the environment that the engine package's win32env.bat sets, as
// cmd.exe reports it after a call to the script. The script gets no argument,
// so no task option ever reaches cmd.exe. Depends on cmd.exe and on the
// absolute engine folder, which holds win32env.bat. Throws when the script fails.
function loadWin32Env(engine, env){
    const script = path.join(engine, "win32env.bat");

    // /s strips the outer quotes and keeps the rest verbatim, so the quoted
    // script path reaches cmd.exe as written. /u writes the output of set in
    // UTF-16LE, so a value in any language survives the pipe.
    const result = spawnSync("cmd.exe", ["/d", "/u", "/s", "/c", `"call "${script}" >nul && set"`],
        { cwd: engine, env, windowsVerbatimArguments: true, windowsHide: true, timeout: 60000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${script} exited with code ${result.status}`);

    const loaded = {};
    for (const line of result.stdout.toString("utf16le").split(/\r?\n/)){
        // Lines such as "=C:=C:\\" hold cmd.exe's folder per drive, not a variable.
        const sep = line.indexOf("=");
        if (sep > 0) loaded[line.slice(0, sep)] = line.slice(sep + 1);
    }
    return loaded;
}

module.exports = {
    // Starts the engine and returns its EngineProcess, or undefined when no process
    // starts. done gets the end of the first process, which others may outlive.
    run: function(options, projectName, done, outputReceived){
        assert(projectName !== undefined, "projectName must be specified");
        assert(options["project-path"] !== undefined, "project-path must be defined");
        
        const windows = os.platform() === "win32";
        const params = [];

        for (var name in options){
            let value = options[name];

            // Skip false booleans
            if (value === false) continue;

            params.push("--" + name);

            // We don't specify "--time true" (just "--time")
            if (typeof value !== 'boolean'){
                params.push(value);
            }
        }

        params.push(projectName);

        // On Windows the API starts the package's Python on run.py the way
        // run.bat does. Node and Bun refuse to spawn a .bat file without a
        // shell (CVE-2024-27980), and a shell would parse the task options.
        const engine = enginePath();
        let command = path.join(engine, "run.sh");
        let args = params;
        if (windows){
            command = path.join(engine, "python", "python.exe");
            args = ["-X", "utf8", path.join(engine, "run.py")].concat(params);
        }

        logger.info(`About to run: ${command} ${args.join(" ")}`);

        if (config.test){
            logger.info("Test mode is on, command will not execute");

            let outputTestFile = appRoot.resolve("tests", "odm_output.txt");
            fs.readFile(outputTestFile, 'utf8', (err, text) => {
                if (!err){
                    let lines = text.split("\n");
                    lines.forEach(line => outputReceived(line));
                    
                    done(null, 0, null);
                }else{
                    logger.warn(`Error: ${err.message}`);
                    done(err);
                }
            });

            return; // Skip rest
        }

        // Launch
        let env = utils.clone(process.env);
        env.ODM_NONINTERACTIVE = 1;
        if (windows){
            try{
                env = loadWin32Env(engine, env);
            }catch(err){
                process.nextTick(() => done(err));
                return;
            }
        }
        // Windows has no way to read the environment of another process
        const mark = windows ? null : EngineProcess.newMark();
        let childProcess = spawn(command, args, {cwd: engine, env: Object.assign(env, mark)});

        childProcess
            .on('exit', (code, signal) => done(null, code, signal))
            .on('error', done);

        childProcess.stdout.on('data', chunk => outputReceived(chunk.toString()));
        childProcess.stderr.on('data', chunk => outputReceived(chunk.toString()));

        return new EngineProcess(childProcess, mark, logger);
    },
    
    getVersion: function(done){
        fs.readFile(path.join(config.odx_path, 'VERSION'), {encoding: 'utf8'}, (err, content) => {
            if (err) done(null, "?");
            else done(null, content.split("\n").map(l => l.trim())[0]);
        });
    },

    getEngine: function(done){
        fs.readFile(path.join(config.odx_path, 'ENGINE'), {encoding: 'utf8'}, (err, content) => {
            if (err) done(null, "odx"); // Assumed
            else done(null, content.split("\n").map(l => l.trim())[0]);
        });
    },

    getJsonOptions: function(done){
        // In test mode, we don't call ODM, 
        // instead we return a mock
        if (config.test){
            let optionsTestFile = appRoot.resolve("tests", "odm_options.json");
            fs.readFile(optionsTestFile, 'utf8', (err, json) => {
                if (!err){
                    try{
                        let options = JSON.parse(json);
                        done(null, options);
                    }catch(e){
                        logger.warn(`Invalid test options ${optionsTestFile}: ${err.message}`);
                        done(e);
                    }
                }else{
                    logger.warn(`Error: ${err.message}`);
                    done(err);
                }
            });

            return; // Skip rest
        }

        const getOdmOptions = (pythonExe, done) => {
            // Launch
            const env = utils.clone(process.env);
            env.ODX_OPTIONS_TMP_FILE = utils.tmpPath(".json");
            env.ODX_PATH = enginePath();
            const shQuote = s =>  {
                s = s.replace(/"/g, "")
                return `"${s}"`;
            }

            let childProcess = spawn(pythonExe, [shQuote(appRoot.resolve("helpers", "odmOptionsToJson.py")),
                    "--project-path", shQuote(env.ODX_PATH), "bogusname"], { env, shell: true });
    
            // Cleanup on done
            let handleResult = (err, result) => {
                fs.exists(env.ODX_OPTIONS_TMP_FILE, exists => {
                    if (exists) fs.unlink(env.ODX_OPTIONS_TMP_FILE, err => {
                        if (err) console.warn(`Cannot cleanup ${env.ODX_OPTIONS_TMP_FILE}`);
                    });
                });
    
                // Don't wait
                done(err, result);
            };
    
            childProcess
                .on('exit', (code, signal) => {
                    try{
                        fs.readFile(env.ODX_OPTIONS_TMP_FILE, { encoding: "utf8" }, (err, data) => {
                            if (err) handleResult(new Error(`Cannot read list of options from AIDM (from temporary file). Is AIDM installed in ${config.odx_path}?`));
                            else{
                                let json = JSON.parse(data);
                                handleResult(null, json);
                            }
                        });
                    }catch(err){
                        handleResult(new Error(`Could not load list of options from AIDM. Is AIDM installed in ${config.odx_path}? Make sure that AIDM is installed and that --odx_path is set properly: ${err.message}`));
                    }
                })
                .on('error', handleResult);
        }
        
        if (os.platform() === "win32"){
            // The API's working folder can be another folder than the one that holds
            // helpers\. Quoted, because the shell splits the path at a space.
            getOdmOptions(`"${appRoot.resolve("helpers", "odm_python.bat")}"`, done);
        }else{
            // Try Python3 first
            getOdmOptions("python3", (err, result) => {
                if (err) getOdmOptions("python", done);
                else done(null, result);
            });
        }
    }
};
