// Unpacks the zip archives a task is created from: the seed archive and the
// archive of a zip address. A task takes regular files only, under the names
// that seedName or imageName accept.
//
// The API reads the list of the archive itself and copies the accepted
// entries, still compressed, into a second archive in which each one is a
// regular file named by its number. The zip tool (libs/ziputils.js) unpacks
// that one into an empty folder, and each file then moves to its place in the
// task. So the same files arrive on every platform and with every tool.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const ziputils = require('./ziputils');

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END = 0x06054b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

const COPY_SIZE = 1024 * 1024;
const MAX_DIRECTORY_SIZE = 32 * 1024 * 1024; // Read whole into memory, at some 100 bytes an entry
const MAX_NAME_SIZE = 255; // Bytes, the limit of the file systems
const MAX_LEFT_OUT = 100; // The files left out that the task output names

// The files a split job of the engine sends (modules/remote.py). They must
// follow the engine's when they change.
const SEED_FILES = new Set([
    'opensfm/camera_models.json',
    'opensfm/reference_lla.json',
    'opensfm/reconstruction.json',
    'opensfm/tracks.csv',
    'opensfm/split_merge_stop_at_reconstruction.txt',
    'opensfm/rs_done.txt',
    'opensfm/features/empty',
    'opensfm/matches/empty'
]);
const SEED_FOLDERS = ['images/', 'opensfm/exif/'];

const isFilename = name => name !== '' && name !== '.' && name !== '..' && !/[/\0]/.test(name) &&
    Buffer.byteLength(name) <= MAX_NAME_SIZE;

// Where an entry of a seed archive goes in the task folder, or null
const seedName = name => {
    if (SEED_FILES.has(name)) return name;
    return SEED_FOLDERS.some(folder => name.startsWith(folder) && isFilename(name.slice(folder.length))) ? name : null;
};

// Where an entry of a zip address archive goes in the images folder, or null.
// The folders of the archive do not count.
const imageName = name => {
    const base = name.slice(name.lastIndexOf('/') + 1);
    return isFilename(base) ? base : null;
};

// True for the folder of an accepted seed name, which an archive may list
const isSeedFolder = name => name.endsWith('/') && [...SEED_FILES, ...SEED_FOLDERS].some(file => file.startsWith(name));

// Windows does not take every file name that a zip can hold
const localName = (name, platform = process.platform) => {
    if (platform !== 'win32') return name;
    return name.split('/').map(part => part
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .replace(/[. ]+$/, end => '_'.repeat(end.length))
        .replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, '_$1')).join('/');
};

const corrupt = () => new Error("Could not extract .zip file, the archive is damaged");

async function read(handle, position, length){
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length){
        const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
        if (bytesRead === 0) throw corrupt();
        done += bytesRead;
    }
    return buffer;
}

const hasSignature = async (handle, position, signature) => (await read(handle, position, 4)).readUInt32LE(0) === signature;

// Finds the central directory. Returns null when the file is not a zip.
async function findDirectory(handle, size){
    // The end record is 22 bytes and a comment of up to 65535 bytes
    const tail = await read(handle, Math.max(0, size - 22 - MAX16), Math.min(size, 22 + MAX16));
    const records = [];
    for (let at = tail.length - 22; at >= 0; at--){
        if (tail.readUInt32LE(at) === END) records.push(at);
    }
    if (records.length === 0) return null;

    // The comment may hold the signature too. The first record whose comment
    // ends with the file counts, or else the last that leads to a directory.
    const ends = at => at + 22 + tail.readUInt16LE(at + 20) === tail.length;
    for (const at of [...records.filter(ends).reverse(), ...records.filter(at => !ends(at))]){
        const directory = await readEnd(handle, size, tail, at);
        if (directory) return directory;
    }
    throw corrupt();
}

// Reads the end record at a position of tail, the last bytes of the file.
// Returns null when it does not lead to a central directory.
async function readEnd(handle, size, tail, at){
    let end = size - tail.length + at;
    let count = tail.readUInt16LE(at + 10);
    let length = tail.readUInt32LE(at + 12);
    let offset = tail.readUInt32LE(at + 16);

    if (end >= 20 && (count === MAX16 || length === MAX32 || offset === MAX32)){
        const locator = await read(handle, end - 20, 20);
        if (locator.readUInt32LE(0) === ZIP64_LOCATOR){
            // Where the locator says, or right before it when other data precedes the zip
            const positions = [Number(locator.readBigUInt64LE(8)), end - 76].filter(p => p >= 0 && p + 56 <= size);
            end = undefined;
            for (const position of positions){
                if (end === undefined && await hasSignature(handle, position, ZIP64_END)) end = position;
            }
            if (end === undefined) return null;
            const record = await read(handle, end, 56);
            count = Number(record.readBigUInt64LE(32));
            length = Number(record.readBigUInt64LE(40));
            offset = Number(record.readBigUInt64LE(48));
        }
    }

    if (offset + length > end) return null;
    if (length > MAX_DIRECTORY_SIZE) throw new Error("Could not extract .zip file, the archive has too many entries");
    if (count === 0) return { count, length, start: offset, base: 0 };

    // Offsets count from the start of the zip, which other data may precede
    for (const base of new Set([end - length - offset, 0])){
        if (await hasSignature(handle, base + offset, CENTRAL_HEADER)) return { count, length, start: base + offset, base };
    }
    return null;
}

// The name of an entry: UTF-8 when the archive says so or when the bytes are
// valid UTF-8, else one character per byte, so that names stay distinct
function entryName(raw, flags, unicodePath){
    let name;
    if (unicodePath && unicodePath.length > 5 && unicodePath[0] === 1 && unicodePath.readUInt32LE(1) === zlib.crc32(raw)){
        name = unicodePath.toString('utf8', 5);
    }else{
        name = raw.toString('utf8');
        if (!(flags & 0x800) && !Buffer.from(name).equals(raw)) name = raw.toString('latin1');
    }
    return name.replace(/\\/g, '/');
}

// Calls each with every entry of the archive, in order. Returns false when the
// file is not a zip.
async function readEntries(handle, size, each){
    const directory = await findDirectory(handle, size);
    if (!directory) return false;

    const central = await read(handle, directory.start, directory.length);
    let at = 0;
    for (let i = 0; i < directory.count; i++){
        if (at + 46 > central.length || central.readUInt32LE(at) !== CENTRAL_HEADER) throw corrupt();
        const flags = central.readUInt16LE(at + 8);
        const nameEnd = at + 46 + central.readUInt16LE(at + 28);
        const extraEnd = nameEnd + central.readUInt16LE(at + 30);
        const next = extraEnd + central.readUInt16LE(at + 32);
        if (next > central.length) throw corrupt();

        const extras = {};
        for (let e = nameEnd; e + 4 <= extraEnd; e += 4 + central.readUInt16LE(e + 2)){
            extras[central.readUInt16LE(e)] = central.subarray(e + 4, Math.min(extraEnd, e + 4 + central.readUInt16LE(e + 2)));
        }

        // The zip64 field holds only the values that do not fit, in this order
        let wide = 0;
        const value = position => {
            const short = central.readUInt32LE(position);
            if (short !== MAX32 || !extras[1] || extras[1].length < wide + 8) return short;
            wide += 8;
            return Number(extras[1].readBigUInt64LE(wide - 8));
        };
        const fullSize = value(at + 24);
        const packedSize = value(at + 20);
        const start = directory.base + value(at + 42);

        const name = entryName(central.subarray(at + 46, nameEnd), flags, extras[0x7075]);
        // The upper half of the attributes is the Unix mode, zero when there is none
        const attributes = central.readUInt32LE(at + 38);
        const type = attributes >>> 28;
        const folder = name.endsWith('/') || type === 4 || (type === 0 && (attributes & 0x10) !== 0);

        each({
            name, folder,
            file: !folder && (type === 8 || type === 0),
            version: central.readUInt16LE(at + 6) & 0xff,
            flags: flags & 0x47, // What the data needs: encryption and method options
            method: central.readUInt16LE(at + 10),
            time: central.readUInt32LE(at + 12),
            crc: central.readUInt32LE(at + 16),
            fullSize, packedSize, start
        });
        at = next;
    }
    return true;
}

// Writes an archive that holds the data of the given entries, each as a
// regular file named by its position in the list
async function writeEntries(source, size, entries, destination){
    // Two entries cannot share their data
    if (entries.reduce((sum, entry) => sum + entry.packedSize, 0) > size) throw corrupt();

    const out = await fs.promises.open(destination, 'wx');
    try{
        let position = 0;
        const write = async data => {
            let done = 0;
            while (done < data.length){
                done += (await out.write(data, done, data.length - done, position + done)).bytesWritten;
            }
            position += data.length;
        };
        const wide = (...values) => {
            const field = Buffer.alloc(4 + 8 * values.length);
            field.writeUInt16LE(1, 0);
            field.writeUInt16LE(8 * values.length, 2);
            values.forEach((value, i) => field.writeBigUInt64LE(BigInt(value), 4 + 8 * i));
            return field;
        };

        const central = [];
        for (const [number, entry] of entries.entries()){
            const local = await read(source, entry.start, 30);
            if (local.readUInt32LE(0) !== LOCAL_HEADER) throw corrupt();
            let from = entry.start + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
            const to = from + entry.packedSize;
            if (to > size) throw corrupt();

            const name = Buffer.from(String(number));
            const offset = position;
            const bigSize = entry.fullSize >= MAX32 || entry.packedSize >= MAX32;
            const bigOffset = offset >= MAX32;

            // The fields that the local and the central header share
            const common = Buffer.alloc(26);
            common.writeUInt16LE(Math.max(entry.version, bigSize || bigOffset ? 45 : 20), 0);
            common.writeUInt16LE(entry.flags, 2);
            common.writeUInt16LE(entry.method, 4);
            common.writeUInt32LE(entry.time, 6);
            common.writeUInt32LE(entry.crc, 10);
            common.writeUInt32LE(bigSize ? MAX32 : entry.packedSize, 14);
            common.writeUInt32LE(bigSize ? MAX32 : entry.fullSize, 18);
            common.writeUInt16LE(name.length, 22);

            const localExtra = bigSize ? wide(entry.fullSize, entry.packedSize) : Buffer.alloc(0);
            const signature = Buffer.alloc(4);
            signature.writeUInt32LE(LOCAL_HEADER, 0);
            common.writeUInt16LE(localExtra.length, 24);
            await write(Buffer.concat([signature, common, name, localExtra]));

            while (from < to){
                const chunk = await read(source, from, Math.min(COPY_SIZE, to - from));
                await write(chunk);
                from += chunk.length;
            }

            const sizes = bigSize ? [entry.fullSize, entry.packedSize] : [];
            const values = bigOffset ? [...sizes, offset] : sizes;
            const extra = values.length > 0 ? wide(...values) : Buffer.alloc(0);
            const head = Buffer.alloc(6);
            head.writeUInt32LE(CENTRAL_HEADER, 0);
            head.writeUInt16LE((3 << 8) | 45, 4); // Made on Unix, so the mode below counts
            const rest = Buffer.alloc(14);
            rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
            rest.writeUInt32LE(bigOffset ? MAX32 : offset, 10);
            common.writeUInt16LE(extra.length, 24);
            central.push(Buffer.concat([head, common, rest, name, extra]));
        }

        const start = position;
        const list = Buffer.concat(central);
        await write(list);

        if (entries.length >= MAX16 || start >= MAX32 || list.length >= MAX32){
            const record = Buffer.alloc(56 + 20);
            record.writeUInt32LE(ZIP64_END, 0);
            record.writeBigUInt64LE(44n, 4);
            record.writeUInt16LE((3 << 8) | 45, 12);
            record.writeUInt16LE(45, 14);
            record.writeBigUInt64LE(BigInt(entries.length), 24);
            record.writeBigUInt64LE(BigInt(entries.length), 32);
            record.writeBigUInt64LE(BigInt(list.length), 40);
            record.writeBigUInt64LE(BigInt(start), 48);
            record.writeUInt32LE(ZIP64_LOCATOR, 56);
            record.writeBigUInt64LE(BigInt(position), 64);
            record.writeUInt32LE(1, 72);
            await write(record);
        }

        const end = Buffer.alloc(22);
        end.writeUInt32LE(END, 0);
        end.writeUInt16LE(Math.min(entries.length, MAX16), 8);
        end.writeUInt16LE(Math.min(entries.length, MAX16), 10);
        end.writeUInt32LE(Math.min(list.length, MAX32), 12);
        end.writeUInt32LE(Math.min(start, MAX32), 16);
        await write(end);
    }finally{
        await out.close();
    }
}

const promised = (fn, ...args) => new Promise((resolve, reject) => fn(...args, err => err ? reject(err) : resolve()));

// On Windows antivirus software may hold a file that was just written
async function moveFile(source, destination){
    for (let retries = 0; ; retries++){
        try{
            return await fs.promises.rename(source, destination);
        }catch(err){
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || retries >= 20) throw err;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
}

async function extract(file, destination, accept, leaveOut, work){
    const packed = path.join(work, "files.zip");
    const unpacked = path.join(work, "files");

    const source = await fs.promises.open(file, 'r');
    const accepted = [];
    let isZip;
    try{
        const { size } = await source.stat();
        isZip = await readEntries(source, size, entry => {
            if (entry.file && accept(entry.name) !== null) accepted.push(entry);
            else leaveOut(entry);
        });
        if (accepted.some(entry => entry.flags & 1)) throw new Error("Could not extract .zip file, the archive needs a password");
        if (isZip) await writeEntries(source, size, accepted, packed);
    }finally{
        await source.close();
    }

    if (!isZip){
        // The zip tool words the error
        await promised(ziputils.test, file);
        throw new Error("Could not extract .zip file, it is not a zip archive");
    }

    // The archive goes first, so that the disk holds two copies and not three
    await fs.promises.unlink(file);

    if (accepted.length > 0){
        await fs.promises.mkdir(unpacked);
        await promised(ziputils.unzip, packed, unpacked);
        await fs.promises.unlink(packed);
    }

    for (const [number, entry] of accepted.entries()){
        const target = path.join(destination, localName(accept(entry.name)));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await moveFile(path.join(unpacked, String(number)), target);
    }
}

// Unpacks file into destination and removes file. accept(name) gives the path
// of an entry in destination, or null to leave the entry out, and leaveOut gets
// each entry left out. The work happens in a folder made next to destination's
// content and removed at the end. cb(err)
function unpack(file, destination, accept, leaveOut, cb){
    const run = async () => {
        const work = await fs.promises.mkdtemp(path.join(destination, ".unpack-"));
        try{
            await extract(file, destination, accept, leaveOut, work);
        }finally{
            await fs.promises.rm(work, { recursive: true, force: true });
        }
    };
    run().then(() => process.nextTick(cb), err => process.nextTick(cb, err));
}

module.exports = {
    MAX_LEFT_OUT,
    seedName,
    imageName,
    localName,

    // Unpacks a seed archive into the task folder.
    // cb(err, { names, more }) with the names of the first entries left out, a
    // long one shortened, and the number of the others
    unpackSeed: (file, projectFolder, cb) => {
        const leftOut = { names: [], more: 0 };
        unpack(file, projectFolder, seedName, ({ name, folder }) => {
            if (folder && isSeedFolder(name)) return;
            if (leftOut.names.length === MAX_LEFT_OUT) leftOut.more++;
            else leftOut.names.push(name.length > MAX_NAME_SIZE ? name.slice(0, MAX_NAME_SIZE) + '...' : name);
        }, err => cb(err, leftOut));
    },

    // Unpacks the archive of a zip address into the images folder. cb(err)
    unpackImages: (file, imagesFolder, cb) => {
        unpack(file, imagesFolder, imageName, () => {}, cb);
    }
};
