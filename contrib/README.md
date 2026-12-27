# Run AIDM API with Docker Compose

Two examples start AIDM API on one machine and keep the results in a folder of that machine:

| File | For |
| --- | --- |
| `docker-compose.cpu.yml` | Processing on the CPU |
| `docker-compose.gpu.yml` | Processing with an NVIDIA GPU. It needs the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) |

You need Docker with the `docker compose` command. Clone this repository and run every command below in this folder. The commands use the CPU file. For the GPU, use `docker-compose.gpu.yml` in its place. Run one of the two at a time: both use the same service and port 3000.

**A node without a token accepts tasks from everyone who reaches its port.** The examples start without a token, and port 3000 is open on every network of the machine. [Set a token](#set-a-token) before others can reach the machine.

## Start

```
docker compose -f docker-compose.cpu.yml up -d
```

Open http://127.0.0.1:3000. The container starts again after a reboot, until you stop it.

## Stop

```
docker compose -f docker-compose.cpu.yml down
```

The results stay in their folder, and the next start shows the finished tasks again.

## Update

The Compose files name one version of the image. Get the new files, then start again:

```
git pull
docker compose -f docker-compose.cpu.yml up -d
```

Docker downloads the new image and replaces the container. The results stay.

## Results

The results are in `data/` next to the Compose files, with one folder for each task. The container writes them as root, so you may need `sudo` to delete them.

The API deletes a finished task and its folder after two days. Copy the results you want to keep, or set `cleanupTasksAfter` to more minutes, as below.

## Set a token

Write the token in `config-default.json`:

```
{
	"token": "your-own-secret"
}
```

Then restart, because the API reads the file only when it starts:

```
docker compose -f docker-compose.cpu.yml restart
```

Every API request now needs the token. In a browser, open `http://127.0.0.1:3000/?token=your-own-secret`. Never commit the file with your token in it.

## Other settings

`config-default.json` replaces the settings file of the image. It holds only what you set, and every setting that it leaves out has its default value. The keys are in the [`config-default.json`](../config-default.json) of the repository. For example, this keeps finished tasks for 30 days:

```
{
	"token": "your-own-secret",
	"cleanupTasksAfter": 43200
}
```

Keep `port` out of the file: the Compose files expect port 3000.

`AIDM_ALLOWED_CLUSTER_HOSTS` lists the nodes that a split job may use, as [Cluster addresses](../README.md#cluster-addresses) describes. Set it in the shell or in a file named `.env` in this folder, then run the start command again:

```
AIDM_ALLOWED_CLUSTER_HOSTS=node.example.com:3000
```
