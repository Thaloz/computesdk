---
description: >-
  Thaloz Box provider for ComputeSDK - Linux VMs with Docker, an auto-stop and
  delete deadline from every create's timeout, file copy and private preview URLs.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# Thaloz Box

[Thaloz Box](https://thz.sh) provider for ComputeSDK. Each sandbox is a Linux VM on Box: Debian 13 on x86_64, with Docker, git, Python and a C toolchain, run as the user `user` with passwordless `sudo`.

A sandbox you forget cleans itself up. The create's `timeout` is the machine's auto-stop, and Box deletes the machine and its disk five minutes after that.

## Installation & Setup

```bash
npm install computesdk @computesdk/provider @computesdk/thz
```

Create a key with the `machines` preset on [app.thz.sh/dashboard/api-keys](https://app.thz.sh/dashboard/api-keys):

```bash
export THZ_API_KEY=thz_...
```

## Usage

```typescript
import { thz } from '@computesdk/thz';

const compute = thz({});
const sandbox = await compute.instances.create({ timeout: 20 * 60_000, sizeClass: 'lg' });

const result = await sandbox.runCommand('docker run --rm hello-world');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/home/user/app/main.py', 'print("hi")');
console.log((await sandbox.runCommand('python3 main.py', { cwd: '/home/user/app' })).stdout);

const url = await sandbox.getUrl({ port: 3000 });

await sandbox.destroy();
```

### Configuration

```typescript
interface ThzConfig {
  /** Box API key (`thz_...`). Falls back to THZ_API_KEY. */
  apiKey?: string;
  /** API base URL. Falls back to THZ_API_URL, then https://api.thz.sh. */
  apiUrl?: string;
}
```

### Create options

| Option | Box behavior |
|---|---|
| `timeout` | Auto-stop, in milliseconds, from 1 minute to 30 days. Default 30 minutes. The machine is deleted 5 minutes after it. |
| `sizeClass` | `md` is `small` (2 vCPU, 4 GB), `lg` is `default` (4, 8), `xl` is `large` (8, 16), `2xl` is `xlarge` (16, 32). |
| `size` | A Box size by name: `small`, `default`, `large` or `xlarge`. |
| `name` | Lowercase letters, digits and `-`, starting with a letter, unique among your machines. |
| `envs` | Variables set for every command. |
| `labels` | Box labels, string keys and values, to find machines later. |
| `snapshotId` | Start from a Box snapshot, by ID or name. |
| `idempotencyKey` | Reuse a key to make a retried create return the same machine. Each create sends a fresh key when you leave it out. |

`sandbox.extendLifetime(ms)` moves the auto-stop and the delete deadline, counted from now.

## Features

- Commands run with `sh` in `/home/user`, or in `cwd`. `timeout` ends a command and its exit code is 124. `background: true` starts a job that keeps running after the call.
- Files are read and written through Box's files API. `mkdir`, `readdir`, `exists` and `remove` run as commands.
- `getUrl({ port })` gives a private HTTPS preview address with its own token. Box shows the token only once, so call `getUrl({ port, newToken: true })` to get a new address for a port you already published. The old address stops working.
- Live output and interactive processes use ComputeSDK's shell runtime over these commands.

## Limits

- Box runs in Europe.
- An account has a running limit and a kept limit, which `thz limits` shows. A create past them fails with `running_limit_reached` or `machine_limit_reached`.
- A command's output is cut at 1 MiB.
- This provider has no pause or templates. Start from a saved machine with `snapshotId`.
