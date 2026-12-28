# Changelog

AIDM API uses [Semantic Versioning](https://semver.org).

The AIDM 0.1.0 release ships engine 0.1.0 with API 2.5.0.

## 2.9.1

2.9.1 is a patch release on top of 2.9.0, dated 2026-12-28. The images and the Windows native packages stay on engine 0.5.0. On Windows the API starts from a working folder apart from its install folder, as AIDM UI starts it. The images start in test mode, the task output names each zip file that a task ignores, and the Docker Compose examples start the AIDM API images. No route, response field, flag or config key is added, renamed or removed.

### Changed

- The task output names each zip file that a task ignores and says that only `seed.zip` is unpacked. This holds for an uploaded zip file with another name, and for a zip file inside the archive of `zipurl` or inside the `images/` folder of `seed.zip`. Before, such a file went away without a word. The task runs as before. The documentation says so too, and it says that an error response has HTTP status 200, so a client must read the `error` field. Evidence: `tests/unit/task-files.test.js` creates tasks with such files through the API, with `7z` and without it (#15).
- The Docker Compose examples in `contrib/` start the AIDM API images, for the CPU and for an NVIDIA GPU, and keep the results in a folder next to the file. The GPU example no longer runs as a privileged container. `contrib/config-default.json` holds only the token, and every other setting keeps its default. `contrib/README.md` says how to start, stop and update, and how to set a token. Evidence: `tests/unit/version-strings.test.js` fails when a file in `contrib/` names another version than `package.json`, and the pull request that closes #12 describes a run of the CPU example.
- The development tools run on Bun. `docs/generateDocs.sh` starts the generator of `docs/swagger.json` with Bun, and its output is unchanged. `Gruntfile.js`, `.jshintrc`, `docs/generateDocs.bat` and the development packages `grunt`, `grunt-contrib-jshint`, `time-grunt` and `nodemon` are removed. Every production package keeps its version. `README.md` says how to restart the server after a change and how to make the API documentation again. Evidence: the comparison of `bun.lock` in the pull request that closes #13.

### Fixed

- On Windows the API reads the engine's list of options when its working folder is not its install folder, also when the install path has spaces. Before, it looked for `helpers\odm_python.bat` in the working folder, and the start stopped with `Cannot read list of options from AIDM (from temporary file)`. The folders `data` and `tmp` stay in the working folder. Evidence: `tests/unit/odm-runner-windows.test.js` checks the command line of the lookup, and the `windows-engine` scenario of the compatibility harness starts the API on Windows from a separate folder and reads `/options` (#145).
- The images start in test mode. `docker run -p 3000:3000 <image> --test` runs a task from its creation to the download of its results, without the engine. Before, the start stopped with `ENOENT: no such file or directory, open '/var/www/tests/odm_options.json'`. The images now hold the sample files that test mode reads, and no other file of `tests/`. Evidence: `tests/unit/image-test-mode.test.js` runs a task on the files that each Dockerfile copies, and the build of each image starts the API in test mode (#143).

## 2.9.0

2.9.0 is a feature release on top of 2.8.0, dated 2026-12-27. Anyone who uses the engine option `--sm-cluster` has one thing to do for the update: set the environment variable `AIDM_ALLOWED_CLUSTER_HOSTS` where the API starts, for example `AIDM_ALLOWED_CLUSTER_HOSTS=node.example.com:3000`. Without it a task with that option fails at the start, and its output names the value to set. No other task needs a new setting. The images and the Windows native packages move from engine 0.4.0 to engine 0.5.0, which adds `--pc-quality ultra-plus` for photos above 42 megapixels. In the API, a canceled task stays canceled until it is restarted, and a restart waits for the end of the last engine. The API also starts when it cannot write its log file, and then logs to the console only. No route, response field, flag or config key is renamed or removed.

With engine 0.5.0, these results of the same survey can differ:

- Points deep below the ground are left out of the point cloud. A survey that had such points gets smaller rasters and an elevation model without their heights. The bottom of a deep and narrow pit can go with them.
- The 2.5D mesh can come out a little different, and with it the orthophoto that is drawn from it.
- A photo that its metadata names as a panorama of the whole sphere is processed as one, also without `--camera-lens`.
- Photos of Parrot Anafi drones, and of an Autel XT705 with early firmware, are paired by their camera angles.
- The capture time counts the time zone that a photo names. The dates in the maps and the report, and the values of `--radiometric-calibration camera+sun`, can change.
- The positions of Skydio X10 photos count with the accuracy that the photos give.
- Calibrated multispectral orthophotos without a thermal band mark 0 as no data.

Some tasks stop earlier than before, or leave out what cannot be used. On Windows, a data folder, a photo or a video with a letter outside a to z in its path or name, such as `café.jpg`, stops the task at the start with a message, unless the code page of the system is UTF-8. A video whose content does not match the ending of its name is left out. `--radiometric-calibration` is switched off when no photo carries data for it. The [engine's changelog](https://github.com/AIDroneMap/aidm/blob/v0.5.0/CHANGELOG.md) has the details, also for a task that runs again in its folder.

### Added

- `AIDM_ALLOWED_CLUSTER_HOSTS` lists the addresses that `--sm-cluster` may contact, separated by commas (#131). `https` works only on port 443 and `http` on every other port. The API hands the variable from its own environment to the engine at every start, in the images and in both Windows native packages, and no task or request can set or change it. `README.md` and the new `.env.example` describe it. Evidence: `tests/unit/task-files.test.js` runs and restarts tasks through the API and reads what the engine gets, and `tests/unit/odm-runner-windows.test.js` checks the start on Windows, Linux and macOS.
- A `seed.zip` may hold `opensfm/rs_done.txt`. Engine 0.5.0 sends this file in the second step of a split job, and it says that the submodel already has its rolling shutter correction. Engine 0.4.0 does not send it. Evidence: `tests/unit/task-files.test.js` sends the seed of a split job through the API, with `7z` and without it (#133).

### Changed

- The images and the Windows native packages build on engine 0.5.0 (#135). `Dockerfile` and `apptainer.def` start from `ghcr.io/aidronemap/aidm:0.5.0`, `Dockerfile.gpu` from `ghcr.io/aidronemap/aidm:0.5.0-gpu`, and `scripts/engine-sha256sums.txt` pins the two Windows archives of the engine release. The image and video extensions, the option names and the driver floor 576.57 are the same as in 0.4.0. Evidence: `tests/unit/engine-pins.test.js` compares the pins with the Dockerfile, and the release dry run builds the images and starts both packages.
- In test mode, `GET /options` answers for `sm-cluster` and `pc-quality` as engine 0.5.0 does, with the new help texts and the choice `ultra-plus` (#135). Evidence: the golden files of the compatibility harness.
- The release workflow's start check of the Windows native packages expects the line that engine 0.5.0 prints for the one-image task (#135). `ENGINE_FAILURE_LINE` holds it word for word, and the rest of the check stays as it is. Evidence: `stages/odm_app.py` of the engine holds the line, and the start check runs in the release dry run of 2.9.0.
- `AGENTS.md` says that the Windows helper `helpers/odm_python.bat` is maintained and names the two checks that run it. `docs/generateDocs.bat` stays unmaintained, because nothing uses it. Evidence: both checks passed in the [release run of 2.8.0](https://github.com/AIDroneMap/aidm-api/actions/runs/51964775407) (#101).

### Fixed

- What a canceled run does late no longer counts for the run that follows it. A task that was canceled and restarted at once could fail or complete when the engine process of the canceled run ended, while its new engine process still ran. The end of the old process, its output lines, its steps after the engine and its place in the queue now change nothing in the new run. The new run builds `all.zip` only after a build or an S3 upload of the canceled run has ended. The webhook is called for the new run only. Evidence: `tests/unit/task-files.test.js` cancels and restarts tasks through the API while the old engine process, the old build and the old upload take time to end, with `7z` and without it (#122).
- Two engines no longer work in one task folder. A cancel sends a signal to the engine and does not wait for its end, so after a quick restart the old engine and the new one could write the same files. A run now starts its engine only when the engine of the last run has ended, and the task output says that it waits. An engine that does not end after a cancel is ended by force: after 60 seconds without output, or after 10 minutes in total, also when the task is not restarted. On Linux this reaches every process that the engine started. On macOS and Windows it reaches the process tree while the first process of the engine still runs. When the engine is still there after that, the new run fails with an error that says so. A cancel no longer sends its signal to the process ids of earlier runs. Evidence: `tests/unit/task-files.test.js` cancels, restarts and removes tasks through the API while the engine ignores the signal, outlives its shell, goes on printing or cannot be reached (#128).
- A canceled task stays canceled until it is restarted. A task that was canceled during the steps after the engine could still end as completed or failed, and its results were still uploaded to S3. The step that runs at the cancel now goes on to its end, and no other step starts. An `all.zip` that was not complete at the cancel is not served. The webhook is called once with the status `CANCELED`, as for a task that is canceled while its engine runs. Evidence: `tests/unit/task-files.test.js` cancels tasks through the API during the postprocessing script, during the build of `all.zip` and during the upload, with `7z` and without it (#129).
- The API starts when it cannot write its log file, for example when it is installed in a read-only folder. It then logs to the console only, with one warning that names the folder, the reason and the key `logger.logDirectory`. The same holds when the file fails later, such as on a full disk. Before, the API did not start, or it lost the log without a message and could stop printing to the console too. Evidence: `tests/unit/log-folder.test.js` starts the API with log folders and log files that no user can write, and takes the folder away while the API runs (#88).
- The unit tests of the download and webhook client count only the requests of that client. Before, a second test run on the same machine could call the port of a test server, and the test failed on the extra request. Evidence: `does not count the requests of another process` in `tests/unit/http-client.test.js` (#87).

## 2.8.0

2.8.0 is a feature release on top of 2.7.1, dated 2026-12-26. The images move from engine 0.2.0 to engine 0.4.0, and results of the same survey can differ: the [engine's changelog](https://github.com/AIDroneMap/aidm/blob/v0.4.0/CHANGELOG.md) says where. It is the first release with native packages for Windows, `windows-x64` for the CPU and `windows-x64-cuda` for NVIDIA GPUs with driver 576.57 or later. Each holds this API and the engine, and the signed release manifest lists both. The API now states which files a task accepts from an archive and which it returns. A client that sends other files in `seed.zip` finds them left out. No route, response field, flag or config key is renamed or removed.

### Changed

- The images and the Windows native packages build on engine 0.4.0 (#116). `Dockerfile` and `apptainer.def` start from `ghcr.io/aidronemap/aidm:0.4.0`, `Dockerfile.gpu` from `ghcr.io/aidronemap/aidm:0.4.0-gpu`. `scripts/engine-sha256sums.txt` pins the two Windows archives of the engine release, so the release workflow assembles and starts both native packages. The image and video extensions and the option names are the same as in 0.2.0. The engine leaves out a photo named `.tif` or `.tiff` that is no TIFF, and its log says so. Evidence: `tests/unit/engine-pins.test.js` compares the pins with the Dockerfile, and [release dry run 51922244193](https://github.com/AIDroneMap/aidm-api/actions/runs/51922244193) builds the images and both packages.
- The API states which files a task accepts from an archive and which it returns. A `seed.zip` may hold regular files under the names that the split jobs of the engine send, and any file directly in `images/`. Every other entry is left out, with one line about it in the task output, up to 100 lines and then the number of the rest, and the task goes on. The archive of `zipurl` gives the images its regular files. A name longer than 255 bytes is left out too, and an archive that needs a password fails the task with an error. Each value of `outputs` is a string with a relative path in the task folder: a value of another type, or one that starts with `-` or `@`, is left out, and when no requested path exists `all.zip` is an archive without files. `all.zip` and the upload to S3 hold files of the task, and of the images root for a task made with `imagesPath`. `all.zip` is built anew on every run, and the download route serves that archive. It answers `Asset not ready` while a run builds its archive, and after a build that did not finish. Until a new run starts to build, the archive of the last run stays available. A task folder may hold only files of the task and, for a task made with `imagesPath`, files of the images root. Any other entry fails the task at the start with an error that names it. Evidence: `tests/unit/task-files.test.js` runs tasks through the API on a small engine, with `7z` and without it (#115).
- The release workflow's start check of the Windows native packages is ready for engine 0.4.0 (#117). `ENGINE_FAILURE_LINE` holds the line that the engine prints when it refuses the one-image task. The check for processes left after the stop now knows a process by its number and its start time, because Windows gives the number of an ended process out again. It no longer counts processes of Windows as processes of the package, and it names each leftover with its start time, parent and program. Evidence: the start check in [release dry run 51922244193](https://github.com/AIDroneMap/aidm-api/actions/runs/51922244193) of #116, the first run with pinned Windows archives.

## 2.7.1

2.7.1 is a patch and feature release on top of 2.7.0, dated 2026-12-09. The images stay on engine 0.2.0. On Windows the API starts the engine again instead of failing every task with `spawn EINVAL`. The API can bind to one address with `--host`, writes its task list on every change so a kill loses no task, and the release workflow can assemble and check Windows native packages when an engine release pins its Windows archives. No existing route, response, flag or config key changes.

### Changed

- The README states the compatibility rule with its exception: existing fields and endpoints stay unless an approved spec removes them, and 2.7.0 removed the two upstream fields from `GET /info` that way. The design note's Mac check command no longer passes `--test`, which cannot work in an image. Evidence: `README.md` and `docs/design/api-2.7.0.md`.
- The API writes its task list whenever a task is added, removed or restarted, or its status code changes. Before, it wrote the list once an hour and at a clean stop, so a stop with `taskkill` or any kill lost the tasks changed since the last write, and the next start deleted their folders, results included. Each write goes to `tasks.json.tmp` in the data folder and is renamed over `tasks.json`, so a kill at any moment leaves a complete file. One write runs at a time, and the changes made during a write share the next one. Progress, output lines and processing time start no write. A failed write is logged and the request that caused it is still answered. The file name and its content do not change, and the hourly write and the write at a clean stop stay. A task that was running comes back queued and starts over, as before. The compatibility harness now fails a scenario in which the API logged a failed write, so the dry run checks the rename on each executable, Windows included. Evidence: `tests/unit/task-list-dump.test.js`, the compatibility harness with its golden files unchanged, and the release workflow's dry run (#95).

### Added

- Native package preparation scripts pin the engine in `scripts/engine-sha256sums.txt`, download its Windows archives by SHA-256 with `scripts/get_engine.py`, and assemble the API zip and engine into a native archive with `scripts/package_native.py`. Assembly checks the engine layout and version, fixes archive metadata, writes a JSON description with the name, size and SHA-256, and refuses assets over 2 GiB. The pin stays at engine 0.2.0 with no native archives until its Windows release exists. Evidence: `tests/unit/engine-pins.test.js`, `tests/unit/get-engine.test.js` and `tests/unit/package-native.test.js` cover pin mismatches, local downloads, fixture layouts, refusals, size boundaries and identical bytes on repeat assembly (#96).
- The release manifest can read native package descriptions and append the Windows CPU and CUDA variants with release asset addresses, sizes and SHA-256 sums. The CUDA entry reads its driver floor from the matching engine pins. Without descriptions, the three container variants are unchanged. Evidence: `tests/unit/release-manifest.test.js` checks fixed bytes with and without native entries, variant order, package fields, refusals and signature verification (#97).
- The API binds its port and its UDP progress receiver to one address, set with `--host <address>` or the `host` key of the config file. With `127.0.0.1` the task API answers on this machine only. Without a host it listens on every interface, as before. The startup log names the address and the port when a host is set, and the progress receiver's log line names its bound address. With `--port auto` only a port in use moves the search to the next port. Any other bind error fails the start with an error that names the address and the port. The API checks the host once before the first port, because on Windows an address this machine does not have is reported as a port in use; such a host fails the start at once. A bind error of the progress receiver stays a warning. The engine sends progress to 127.0.0.1, so with a host other than 127.0.0.1 or 0.0.0.0 tasks report no progress; the help text says so. Routes, responses and the token check do not change. Evidence: `tests/unit/host.test.js`, the `host` and `host-refusal` scenarios of the compatibility harness, and the release workflow's dry run, which runs both scenarios on the three executables, Windows included (#94).
- The release workflow assembles the Windows native packages, starts each one on a Windows runner with a real task before the manifest is built, and attaches them to the release. It does this only when `scripts/engine-sha256sums.txt` pins both Windows archives of the engine the images are built on. The pin of engine 0.2.0 has none, so the 2.7.1 release builds no native packages and its manifest keeps the three container variants. Evidence: `tests/unit/release-manifest.test.js` covers the manifest with and without native entries (#107).

### Fixed

- On Windows the API starts the engine without the `spawn EINVAL` error that stopped every task. Bun and Node refuse to start a `.bat` file without a shell, so the API no longer starts `run.bat`. It loads the environment that the engine's `win32env.bat` sets, through `cmd.exe` with no task option on that command line, then starts the package's `python\python.exe -X utf8 run.py` with the task options as plain arguments and no shell, as `run.bat` does. Linux and macOS still start `run.sh` unchanged. Evidence: `tests/unit/odm-runner-windows.test.js` checks the Windows command, the `cmd.exe` line, the environment, option values that `cmd.exe` would read as syntax, a failed `win32env.bat`, output streaming and the exit code, the unchanged `run.sh` start, and a relative `--odx_path`, which now resolves against the API's working folder before the engine starts there. On Windows the compatibility harness scenario `windows-engine` runs one real task through the API without `--test`, on a minimal engine package with a relative `--odx_path`, and checks the environment, the Python start, the task option, the output and `all.zip` (#111).

## 2.7.0

2.7.0 is the task API of AIDroneMap 0.2. It is released together with engine 0.2.0 and the first tag of [aidm-ui](https://github.com/AIDroneMap/aidm-ui), and its images are built on engine 0.2.0. Each release now publishes a signed manifest, `manifest.json` with `manifest.json.sig`, and aidm-ui installs the engine from it. The API can listen on a Unix socket next to its port. It can also create a task from a folder on its own machine, through links instead of copies. Every release archive bundles 7-Zip, so zip uploads and zip addresses need no tool on the `PATH`. On an archive, a corrupt zip therefore fails with a message that names 7-Zip where it named `unzip` before. `GET /info` no longer returns `upstreamVersion` and `engineUpstreamVersion`: a client that read them finds them absent.

### Added

- Each release publishes `manifest.json` and its raw Ed25519 signature `manifest.json.sig` next to the archives, and aidm-ui installs the engine from them. The manifest names the three images `linux-amd64-cpu`, `linux-arm64-cpu` and `linux-amd64-gpu`, each by digest, with its download size and `taskApiSocket: true`. It carries the sequence number 2007000 and the lowest aidm-ui version that can read it, 0.1.0, from the new `minimumUiVersion` key of `package.json`. The tag run signs the manifest and checks the signature against `.github/manifest-public-key.txt` before it uploads anything, so a wrong key fails the release. `scripts/release-manifest.js` has the three commands: `build` writes the manifest from the digest files and the image sizes in the registry, `sign` signs it with a key read from standard input, and `verify` checks a signature against a public key file. Evidence: `tests/unit/release-manifest.test.js` covers the sequence rule, the size rule, byte-exact output and the sign and verify round trip, and the release workflow's dry run signs the manifest with a key made in the run and checks it with aidm-ui's own verifier (#25, #72, #73).
- The API can listen on a Unix socket path next to its port, set with `--socket <path>` or the `socket` key of the config file. Every route and the token check are the same on both. The API creates the socket with mode 0600 and removes it on SIGTERM and SIGINT. At start it removes a socket left at the path by a crash; any other file there stops the start and stays. Windows refuses the option with an error. Evidence: `tests/unit/task-api-socket.test.js`, the `socket` and `socket-token` scenarios of the compatibility harness (the Windows executable checks the refusal instead), and the release workflow's dry run (#34).
- A task can now be created from a folder the API can read. The new form field `imagesPath` works at `POST /task/new/init` and `POST /task/new` when the API runs with `--images_root` (config key `imagesRoot`) and the folder lies inside that root. `GET /info` then returns `"imagesPath": true`. Without the root the key is absent and the field is refused. The API links the top-level image and video files of the folder into the task, with a hard link or, when that fails, an absolute symbolic link. It never writes into the folder, and removing the task removes only the links. A move of the staging folder across devices keeps the links as links. Each refusal is an error in the response. Evidence is in `tests/unit/images-path.test.js`, `tests/unit/images-path-links.test.js`, the `images-path` harness scenario and the dry run on the three executables. In `golden/default.json` only the hash and length of the served `swagger.json` change (#47).
- Every release archive bundles 7-Zip 26.05 in `apps/7z/`, so zip uploads, zip addresses and `all.zip` work on every platform with no zip tool installed. The Linux archives carry the static `7zzs`, the Windows archive `7za.exe` from the Extra package. `scripts/get-7zip.sh` downloads the official builds and checks them against `scripts/7zip-sha256sums.txt`. `THIRD-PARTY-NOTICES.txt` carries the licence text of each package, with the unRAR restriction on Linux. The compiled executable uses the bundled 7-Zip before any tool on the `PATH`, to extract zip files and to build `all.zip`. Source mode and the images still try `unzip`, then `7z`. Evidence: `tests/unit/get-7zip.test.js`, `tests/unit/apps.test.js`, `tests/unit/ziputils.test.js`, `tests/unit/third-party-notices.test.js`, and the release workflow's dry run, which builds the archives and runs the harness on each executable with the bundled 7-Zip as its only zip tool, Windows included (#8, #74, #75).

### Changed

- The images are built on engine 0.2.0: `ghcr.io/aidronemap/aidm:0.2.0` in `Dockerfile` and `apptainer.def`, `ghcr.io/aidronemap/aidm:0.2.0-gpu` in `Dockerfile.gpu`. The release manifest names engine 0.2.0. The API `version` is `2.7.0`, and `tests/unit/version-strings.test.js` checks every file that states it. Evidence: the release workflow's dry run builds the three images on engine 0.2.0 and runs a task through the GPU image (#76).
- On a release archive, a corrupt zip now fails with "Could not extract .zip file, 7z exited with code 2", because the archive runs its bundled 7-Zip. An installation with `unzip` on the `PATH` saw "Could not extract .zip file, unzip exited with code 9" before. The shape of the error is the same, and source mode and the images still run `unzip` first. The compatibility harness treats the two texts as equal in that one step, so no golden file changes. Evidence: `tests/unit/ziputils.test.js` and `tests/unit/compat-tool-message.test.js` (#74).
- Old dependencies were replaced or upgraded, one change per dependency, under the plan in `docs/specs/0002-dependency-cleanup.md` (#11). `uuid`, `mv`, `rimraf` and `request` are gone: the API uses what the runtime provides instead. Requests and responses are the same, and the compatibility harness passes with its golden files unchanged by these changes. The entries below name each change and its tests.
- Task IDs use `crypto.randomUUID()` instead of the `uuid` dependency. UUIDv4 format, uniqueness and supplied-ID validation are covered by `tests/unit/task-uuid.test.js` (#48).
- `mv` is replaced with filesystem moves and a cross-device copy fallback for uploads, seed files and GCP files. Copy errors keep the source. Regression tests cover moves, collisions and failures (#50).
- `rimraf` is replaced with asynchronous recursive `fs.rm`. Missing paths are harmless, and removal errors still reach callbacks. Its unused transitive copy is gone too. Regression tests cover task deletion, upload cleanup and stale directories (#49).
- ZIP URL downloads and task webhooks use built-in HTTP support instead of the deprecated `request` dependency. Downloads keep HEAD before GET, redirects and the existing invalid-URL and connection-refused messages. Webhooks keep their JSON payloads and retry policy. Regression tests in `tests/unit/http-client.test.js` cover these cases and failed download streams (#10).
- `archiver` is pinned to 8.0.0, and the ZIP fallback uses its `ZipArchive` constructor. Regression tests check complete archive contents, output-close ordering and error callbacks in `tests/unit/archive-fallback.test.js` (#53).
- `busboy` is upgraded to exactly 1.6.0, and multipart upload parsing is adapted to it. Upload regression tests cover fields, safe filenames, completion, malformed input, interrupted streams and cancellation in `tests/unit/storage.test.js` (#51).
- `node-schedule` is pinned to 2.1.2. Task cleanup still runs hourly, and runtime checks still run every minute when enabled. `tests/unit/task-schedules.test.js` checks the callbacks, schedules and cancellation (#54).
- `systeminformation` is pinned to 5.33.18. Tests in `tests/unit/systeminformation.test.js` cover the callbacks, the `/info` field mapping and credential-free S3 upload sizing, and keep the CPU and memory values the same (#52).

### Fixed

- Test mode returns a valid, self-contained textured model where it returned an invalid GLB placeholder. Scene, geometry and embedded-texture checks are in `tests/unit/model-fixture.test.js`; the compatibility harness checks archived model bytes and skip-output behavior (#67).
- Postprocessing reports an existing Entwine point cloud once, even when both `entwine` and `untwine` are installed. When output is missing, it tries `entwine` first and falls back to `untwine` if `entwine` is missing or fails. Regression tests in `tests/unit/postprocess.test.js` cover tool selection, temporary directory cleanup and nonfatal failures (#35).
- Without `7z`, wildcard outputs now reach `glob` and are included in `all.zip` instead of being skipped or throwing because the import was missing. Temporary engine-options files that cannot be deleted now produce a warning instead of a `TypeError`. Regression coverage is in `tests/unit/error-paths.test.js` (#14).
- In 2.6.1, `docs/swagger.json`, `docs/index.adoc` and the `/swagger.json` the API serves said version 2.5.0. They now say the API version, and a unit test fails when a file that states the API version disagrees with `package.json` (#37).

### Removed

- `GET /info` no longer returns `upstreamVersion` and `engineUpstreamVersion`, and the startup line no longer prints them. This is a contract change made under the 2.7.0 spec and ADR 0004: a client that read either key now finds it absent, and `version` is the API version. The four golden files that record `/info` (`default`, `limits`, `token`, `zip-input-no-tools`) change only by the two keys (and, in `default`, the length and hash of the served `swagger.json`), and `tests/unit/systeminformation.test.js` checks that the response has neither (#69).

## 2.6.1

AIDM API now runs on Bun and ships as one compiled executable. API behaviour is unchanged.

There is no 2.6.0 release. The tag `v2.6.0` exists, but its release run failed on GitHub's new Ubuntu 26.04 runners and published nothing (#29). Two checks in the release workflow broke there, not the API (#27, #28). 2.6.1 has the same changes, listed below.

### Changed

- The API runs on Bun 1.4.4, compiled into one executable with `bun build --compile`. The images contain no Node.js.
- The images build in two stages. The first stage compiles the API on the official Bun image. The second stage copies the executable and the resource files onto the engine image. `Dockerfile`, `Dockerfile.gpu` and `apptainer.def` all work this way.
- The image entry point is now `/var/www/aidm-api`. Flags passed to `docker run` work as before. If you override the entry point with `node index.js`, switch to `/var/www/aidm-api`.
- Resource files (`config-default.json`, `public/`, `helpers/`, `scripts/`, `docs/swagger.json`) are found in the executable's folder. Files the API writes (`data/`, `tmp/`) stay relative to the working directory.
- Dependencies are locked in `bun.lock`, and builds install exactly those versions. The version ranges in `package.json` are the same.
- Compiled builds do not read `.env` or `bunfig.toml` from the working directory, like Node.js 14.
- Errors for invalid JSON use Bun's wording. This covers an invalid `options` field on `POST /task/new`, and an invalid JSON body on `POST /task/cancel`, `/task/remove` and `/task/restart`. For example, `{"error": "Unexpected token n in JSON at position 1"}` is now `{"error": "JSON Parse error: Expected '}'"}`. The response shape and status code are the same.
- The API `version` is `2.6.1`. `services/nodeodx.service` starts `/www/aidm-api`.
- Each release has archives for linux-x64, linux-arm64 and windows-x64, each with the executable and the files it needs, plus a `SHA256SUMS` file. On Windows, only test mode works today.

### Fixed

- When neither `unzip` nor `7z` is installed, a task with a zip file (an upload or `zipurl`) now fails with the error "Could not extract .zip file, neither unzip nor 7z is installed". Before, the server crashed with "Callback was already called". The API also logs a warning at startup when both programs are missing. Fixes #9.
- When `7z` is not installed, a task no longer completes before `all.zip` is fully written. The API built the archive with its JavaScript fallback and reported completion when the archiver finished, before the file was closed. A client that downloaded `all.zip` right away got a truncated file or a wrong `Content-Length`. The task now completes when the file is closed. Fixes #17.

### Removed

- `install_deps.sh`, `node.sh`, `processes.json` and `scripts/winbundle.js`. The executable replaces them.
- The `node-unzip-2` dependency, which was the last fallback for zip files. Its dependencies `binary`, `buffers` (which had no licence), `chainsaw`, `fstream`, `match-stream`, `over`, `pullstream`, `slice-stream`, `setimmediate` and `traverse` go with it, and so do the packages that only they needed.

### Not changed

- Endpoints, request and response fields, command-line flags, JSON config keys and the output layout are the same as in 2.5.0.

### Known limitations

- On x64, the executable needs a CPU with SSE4.2 (Nehalem, 2008 or newer). Node.js 14 ran on any x86-64 CPU.
- Images are for Linux only. The CPU image runs on x86-64 and arm64, the GPU image on x86-64 only.

## 2.5.0

The first AIDM API release. It is NodeODX 2.4.0, packaged and named as AIDM API, and runs on the AIDM 0.1.0 engine. API behaviour is unchanged.

### Added

- `GET /info` has two new fields. `upstreamVersion` holds `NodeODX 2.4.0`. `engineUpstreamVersion` holds the ODX version the engine is based on, `ODX 3.8.4`, read from the engine's `UPSTREAM_VERSION` file.
- At startup, the log shows the API and engine versions, for example `AIDM API 2.5.0 (NodeODX 2.4.0), engine aidm 0.1.0 (ODX 3.8.4)`.

### Changed

- The API `version` is `2.5.0`. It is a minor version because the only API change is two new optional fields.
- The default base images are `ghcr.io/aidronemap/aidm:0.1.0` and `ghcr.io/aidronemap/aidm:0.1.0-gpu`.
- With the AIDM 0.1.0 engine, `GET /info` reports `engine` as `aidm` and `engineVersion` as `0.1.0`.
- The web page, `--help` and engine error messages say AIDM API or AIDM.
- The images carry OCI labels for source, version, licence, title and description, in place of the `MAINTAINER` line.

### Not changed

- Endpoints, request and response fields, command-line flags and JSON config keys are the same as in NodeODX 2.4.0. No field was removed or renamed.
- The log file is still named `NodeODX.log`, because the `instance` config key sets it.

### Known limitations

- The image runs Node.js 14, which no longer receives security updates. Moving to a supported Node.js release is planned as its own change.
- Images are for Linux only. The CPU image runs on x86-64 and arm64, the GPU image on x86-64 only.
