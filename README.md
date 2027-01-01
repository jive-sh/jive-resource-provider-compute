# jive-resource-provider-compute

The Jive compute provider defines how workflows and operators run container images on dedicated machines and share
files across compute systems. A worker can run persistently as a warm VM until removed, or run one bounded task with
an optional timeout. Workers can mount the same filesystem, so they can share inputs and caches without copying files
to each machine.

For example, a warm worker can mount shared sources read-only and a shared cache read-write, omitting `timeoutSeconds`
so the machine stays up until explicitly removed:

```ts
const spec = {
  pool: "build",
  name: "warm-1",
  image: "ghcr.io/acme/worker:1.0.0",
  command: [],
  environment: {},
  cpus: 4,
  memoryGib: 8,
  filesystems: [
    { filesystem: "build/sources", path: "/src", readOnly: true },
    { filesystem: "build/cache", path: "/cache" },
  ],
  network: { kind: "internet" },
};
```

Each entry in `filesystems` names a filesystem on the worker's connection and an absolute path inside its container.
Omit `readOnly` or set it to `false` for read-write access; set `readOnly: true` for a read-only mount. Set optional
`immutableId` when mounting a bound filesystem so the connector mounts that exact bound volume rather than another
share later created with the same `<pool>/<name>`. Use `filesystems: []` when the worker needs no mounts.

This package extends [`jive-abstract-resource-provider`](https://www.npmjs.com/package/jive-abstract-resource-provider),
which provides `defineResourceProvider`, `defineResourceType`, `segmentedId`, and the `jive-resource-provider` CLI.
Signing in, the gate that checks every call, and `defineConnector` belong to
[`jive-abstract-connector`](https://github.com/jive-sh/jive-abstract-connector). The definition is in
`src/internal/public/compute.ts`.

## Resource types

| Type | Label | Module | Is | Permissions |
| --- | --- | --- | --- | --- |
| `worker` | Workers | `workers` | One machine running a container image—persistently or with an optional timeout—with its filesystem mounts and network access | `run` (create, get, remove and their bound variants), `administer` (list, update) |
| `filesystem` | Filesystems | `filesystems` | Shared files that persist after workers exit | `mount` (get), `administer` (create, list, update, remove) |

Workers and filesystems have IDs of the form `<pool>/<name>` (lowercase letters, digits and inner dashes, at most
40 characters each). A connection's reach lists the pools it covers.

## Running a worker from a workflow

A workflow declares one `worker` resource with the `run` permission. The organization binds it to one named pool,
such as `build`. The launcher derives the caller, connection and pool ID from that installed binding internally.
All three operations check `run` on the same pool (`authorizeOn: "createdIn"`) and take an `owner` string carrying
the workflow holder (for example `"workflow:<name>"`).

1. `workers.createBound` takes the pool as `id`, the usual worker `spec`, and `owner`. The connector checks that
   `spec.pool` matches the binding and records `owner` as who owns the worker.
2. `workers.getBound` takes the same `id`, the full worker ID as `worker` (for example `build/compile-12`), and
   `owner`.
3. `workers.removeBound` takes the same arguments as `workers.getBound` (`id`, `worker`, and `owner`) and stops the
   worker.

Before reading or removing a worker, the connector checks that it belongs to that pool and connection and that
`owner` matches the recorded owner. Sharing a pool gives workflows no access to each other's workers. The connector
runs cleanup without creating per-worker grants. Each bound operation returns the same results as its standard
counterpart.

Operators and CI can still use `workers.create` with `run` on the pool, `workers.get` and `workers.remove` with `run`
on the exact worker ID, and `workers.update` or `workers.list` with `administer`.

## A worker's life

1. `create` starts the machine from the spec: its `image`, `command`, `environment`, the least `cpus` and `memoryGib`
   it needs, its `filesystems`, its `network` (`none`, `addresses` with optional ports, or `internet`), and an optional
   `timeoutSeconds`. It answers `inProgress` while the machine starts, or `ready` once created.
   - **Persistent warm VM (omit `timeoutSeconds`):** The machine and container run without a timeout expiry until the
     container exits on its own or `remove` is called.
   - **Bounded one-shot worker (set `timeoutSeconds`):** Past the deadline, the container is stopped, its machine is
     removed, and the worker ends `timedOut`.
2. `get` answers the worker's `state` (`starting`, `running`, `succeeded`, `failed` or `timedOut`) and its current
   `image`. Once the container exits it also answers the container's `exitCode` and the end of what it printed
   (`output`, at most 64 KiB). The `machines` count drops to 0 once the connector removes the worker's machine. A count
   above 0 after the worker ends means a machine is still running.
3. `update` rolls an active worker in place to a new `image`, `command`, or `environment` while keeping the same
   worker ID, pool, size, mounts, and network policy:

   ```ts
   await workers.update({
     connection,
     caller,
     id: "build/warm-1",
     changes: { image: "ghcr.io/acme/worker:1.1.0" },
   });
   ```

   Updating a worker requires `administer` on the worker ID and never extends an existing `timeoutSeconds` deadline.
4. Once a worker has ended—by exiting, by failing to start, or (when `timeoutSeconds` was set) by passing its
   deadline—its machine is removed. The connector does this whoever asks, and `get` keeps answering the result.
   `remove` stops the worker and removes its machine at once.

For timed workers, a connector promises that no machine outlives its worker's deadline by more than the time its own
cleanup takes. Its README says how it keeps that promise, how it takes the result back, and how `update` rolls the
machine.

## Decisions

- **One machine per worker.** The sandbox is the machine, so whatever runs with root inside the container never
  reaches another worker. The network policy is applied to the whole machine.
- **Persistent by default, bounded on demand.** Warm VMs omit `timeoutSeconds` and stay up without artificial expiry.
  One-shot jobs still pass `timeoutSeconds` for hard deadline enforcement.
- **In-place image updates.** Operators with `administer` can update `image`, `command`, or `environment` on a running
  worker without changing its ID or pool.
- **Filesystems outlive workers.** An organization creates a filesystem once with `administer`. Removing or updating a
  worker leaves the filesystem available to other workers.
- **An organization's deploy makes a filesystem its manifest declares.** A filesystem's `setup` (below) takes the size
  and region it is made with, neither with a default, so nothing that costs money is made that the manifest didn't size
  and place. It finds before it makes, so it makes each filesystem once, and it never resizes, moves or removes one.

## Implementing it

A connector lists this provider with every other provider its account offers, under one sign-in:

```ts
import { defineConnector } from "jive-abstract-connector";
import { compute } from "jive-resource-provider-compute";

export const connector = defineConnector({ providers: [compute], system });
```

The component implements `ComputeComponentApi` through its `connection`, `workers` and `filesystems` modules.
The connector's build checks their functions against that type. The connector must check `mount` on each filesystem
before mounting it and enforce each mount's access mode on both `create` and `update`. A worker's `run` or `administer`
grant alone gives no filesystem access.

A filesystem's `mount` grants may be pinned to the share's immutable id (`pinnedPermissions: ["mount"]`, 0.4.0): when an
organization binds a workflow's filesystem with that id, the workflow platform pins the `mount` grant to it and passes
`immutableId` on the worker's `filesystems` mount entry (0.6.0), and the connector must mount that exact bound volume
and refuse the mount when the `<pool>/<name>` it names is now another share. `administer` grants stay on the name.

A filesystem declares `setup` (0.7.0), which an organization's deploy alone runs (`connectors:runDeploySetup` in
`jive-abstract-organization`), for a filesystem its manifest declares with `setup.args`:
`setup({ connection, organization, id, sizeGib, region })`, where `id` is the `<pool>/<name>` the filesystem is made at
(`authorizeOn: "createdIn"`, needing `administer` there). The connector:

- answers `ready` with the one filesystem `id` names, made earlier or now, and its `immutableId` (the share's own id at
  its system), which the organization pins the workflows' bindings of it to;
- finds that filesystem before making one, so a repeated or retried deploy, or one after a lost answer, makes no second;
- refuses, making nothing, where it can't tell which filesystem `id` is (several have its name, or it can't list them),
  or the one there is in another region or smaller than declared;
- never resizes, moves or removes a filesystem: removing the declaration from the manifest leaves it and its data.

## Developing

```sh
bun install
bun run jive:cicd:build:plan
bun run jive:cicd:build
bun run jive:cicd:audit
bun run validate
```
