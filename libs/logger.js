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

let config = require('../config');
let winston = require('winston');
let fs = require('fs');
let path = require('path');
let appRoot = require('./appRoot');

// Writes plain text lines into the log folder. The file transport of winston
// keeps an error of its file to itself, and then holds up every other
// transport of the logger. This one reports the error.
class LogFile extends winston.transports.File{
    _createStream(source){
        return super._createStream(source).on('error', err => this.emit('error', err));
    }
}

const format = winston.format.simple();
const level = config.logger.level; // Level of log messages
const logDirectory = config.logger.logDirectory || appRoot.root;

const logger = winston.createLogger({
    transports: config.deamon ? [] : [new winston.transports.Console({ level, format })]
});

// Without its file the log goes to the console, also when the API runs as a daemon
let file = null;
const consoleOnly = err => {
    if (file) logger.remove(file);
    file = null;
    if (logger.transports.length === 0) logger.add(new winston.transports.Console({ level, format }));
    logger.warn(`Cannot write the log file in ${logDirectory} (${err.message}). The log goes to the console only. ` +
        "To keep a log file, set logger.logDirectory in the configuration file to a folder that the API can write.");
};

// The file can also fail later, such as on a full disk
logger.on('error', (err, transport) => {
    if (transport instanceof LogFile){
        if (transport === file) consoleOnly(err);
    }else throw err;
});

try{
    fs.accessSync(logDirectory, fs.constants.W_OK); // The transport would make a missing folder
    file = new LogFile({
        format,
        filename: path.join(logDirectory, config.instance + ".log"), // Write to projectname.log
        maxsize: config.logger.maxFileSize, // Max size of each file
        maxFiles: config.logger.maxFiles, // Max number of files
        level
    });
    logger.add(file);
}catch(err){
    consoleOnly(err);
}

module.exports = logger;
