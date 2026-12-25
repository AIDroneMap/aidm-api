const processRunner = require('./processRunner');
const config = require('../config');

// Runs the program for unzip or the one for 7z on the archive, whichever this
// machine uses. cb(err) with an error that names the program
function run(unzip, sevenZ, options, cb){
    let program, name;
    if (config.hasUnzip && !config.sevenZFirst) [program, name] = [unzip, "unzip"];
    else if (config.has7z) [program, name] = [sevenZ, "7z"];
    else return cb(new Error("Could not extract .zip file, neither unzip nor 7z is installed"));

    program(options, (err, code, _) => {
        if (err) cb(err);
        else if (code === 0) cb();
        else cb(new Error(`Could not extract .zip file, ${name} exited with code ${code}`));
    });
}

module.exports = {
    unzip: function(file, outputDir, cb){
        run(processRunner.unzip, processRunner.sevenUnzip, { file, destination: outputDir }, cb);
    },

    // Reads the archive and writes nothing
    test: function(file, cb){
        run(processRunner.unzipTest, processRunner.sevenUnzipTest, { file }, cb);
    }
}
