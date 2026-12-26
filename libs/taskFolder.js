// Finds the entries of a task folder that are not files of the task. A task
// folder holds folders, regular files, links inside the task, and links to the
// files under the images root that imagesPath put there (ADR 0002).

const fs = require('fs');
const path = require('path');
const { accepted, inside } = require('./imagesPath');

// The folders that hold links to files under the images root: the two the API
// fills, and the images folder of each submodel that the engine makes
const LINKED_FOLDERS = ['images', 'gcp'];

const GONE = ['ENOENT', 'ENOTDIR'];

// The real path of a link's target. A target that does not exist, such as a
// photo on a drive that is not mounted, counts by the path the link names.
async function resolveLink(link){
    try{
        return { target: await fs.promises.realpath(link), exists: true };
    }catch(err){
        const text = await fs.promises.readlink(link);
        const named = path.isAbsolute(text) ? text : path.dirname(link) + path.sep + text;
        try{
            return { target: path.join(await fs.promises.realpath(path.dirname(named)), path.basename(named)), exists: false };
        }catch(e){
            return { target: path.resolve(named), exists: false };
        }
    }
}

async function isTaskLink(link, project, imagesRoots){
    const { target, exists } = await resolveLink(link);
    if (inside(project, target)) return true;
    if (!LINKED_FOLDERS.includes(path.basename(path.dirname(link))) || !accepted(path.basename(link))) return false;
    if (!imagesRoots.some(root => inside(root, target))) return false;
    return !exists || (await fs.promises.stat(target)).isFile();
}

async function find(projectFolder, imagesRoot){
    const found = [];
    let project;
    try{
        project = await fs.promises.realpath(projectFolder);
    }catch(err){
        if (GONE.includes(err.code)) return found; // No folder, no entries
        throw err;
    }

    const imagesRoots = [];
    if (imagesRoot){
        imagesRoots.push(path.resolve(imagesRoot));
        try{
            imagesRoots.push(await fs.promises.realpath(imagesRoot));
        }catch(err){
            // Not mounted: the links count by the path they name
        }
    }

    const folders = [Buffer.from(project)];
    while (folders.length > 0){
        const folder = folders.pop();
        // Names as bytes: a name does not have to be valid UTF-8
        for (const name of await fs.promises.readdir(folder, { encoding: 'buffer' })){
            const entry = Buffer.concat([folder, Buffer.from(path.sep), name]);
            let stats;
            try{
                stats = await fs.promises.lstat(entry);
            }catch(err){
                if (GONE.includes(err.code)) continue;
                throw err;
            }
            if (stats.isDirectory()) folders.push(entry);
            else if (!stats.isFile()){
                const file = entry.toString();
                // A link whose name is not valid UTF-8 is none that the API or the engine made
                if (!stats.isSymbolicLink() || !Buffer.from(file).equals(entry) || !await isTaskLink(file, project, imagesRoots)){
                    found.push({ entry, name: path.relative(project, file) });
                }
            }
        }
    }
    return found;
}

async function remove(projectFolder, imagesRoot){
    for (const { entry } of await find(projectFolder, imagesRoot)) await fs.promises.unlink(entry);
}

const withCallback = fn => (projectFolder, imagesRoot, cb) => {
    fn(projectFolder, imagesRoot).then(result => process.nextTick(cb, null, result), err => process.nextTick(cb, err));
};

module.exports = {
    // cb(err, [{ name }]) with the path of each such entry in the task folder
    find: withCallback(find),

    // Removes those entries, and never what a link leads to. cb(err)
    remove: withCallback(remove)
};
