import { v } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  ensuredOf,
  missing,
  OPERATION_DEFAULTS,
  personNeeded,
  refused,
  segmentedId,
  SETUP_DEFAULTS,
  type ComponentName,
  type OperationDefinition,
  type ProviderComponentApi,
} from "jive-abstract-resource-provider";

/** Pools, workers and filesystems share the same naming rules. */
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/**
 * Workers and filesystems are named `<pool>/<name>`. The pool is what a connection's reach names (an organization's
 * workflows, say), so an organization connects its compute account once and grants each workflow the pools it uses.
 */
const pooledId = segmentedId({
  parts: [
    { name: "pool", allowed: NAME },
    { name: "name", allowed: NAME },
  ],
  ignoresCase: false,
  reach: "pool",
});
const poolId = segmentedId({ parts: [{ name: "pool", allowed: NAME }], ignoresCase: false, reach: "pool" });

/**
 * What a worker may reach on the network, which its step's kind decides. `none`: nothing but what the compute system
 * itself needs to start the worker and take its result back. `addresses`: those CIDR blocks, on the ports given (all
 * where none are). `internet`: everything.
 */
export const network = v.union(
  v.object({ kind: v.literal("none") }),
  v.object({ kind: v.literal("addresses"), addresses: v.array(v.string()), ports: v.optional(v.array(v.number())) }),
  v.object({ kind: v.literal("internet") }),
);

/** How a worker ended, or that it hasn't. */
export const workerState = v.union(v.literal("starting"), v.literal("running"), v.literal("succeeded"), v.literal("failed"), v.literal("timedOut"));

/** What a worker runs and on what: every field of its spec but where it is and what it is called. */
const launchFields = {
  /** The image the task runs, as a registry names it: `ghcr.io/acme/step:1.2.0`. */
  image: v.string(),
  /** The image's command, replaced; the image's own where empty. */
  command: v.array(v.string()),
  environment: v.record(v.string(), v.string()),
  /** The least the machine must have; the connector picks its system's cheapest size that has both. */
  cpus: v.number(),
  memoryGib: v.number(),
  /**
   * Mount a filesystem from the same connection by its `<pool>/<name>` id. Omit `readOnly` for read-write access.
   * When `immutableId` is set, the connector mounts that exact bound volume rather than another share with the same name.
   */
  filesystems: v.array(
    v.object({
      filesystem: v.string(),
      path: v.string(),
      readOnly: v.optional(v.boolean()),
      /** Optional immutable ID of the mounted volume so the connector mounts the exact bound volume. */
      immutableId: v.optional(v.string()),
    }),
  ),
  network,
  /**
   * Optional time limit in seconds from when `create` is answered. When set, the container is stopped, its machine is
   * removed, and the worker ends `timedOut` once the deadline passes. When omitted, the worker runs persistently until
   * its container exits or `remove` is called.
   */
  timeoutSeconds: v.optional(v.number()),
};

const workerSpec = v.object({ pool: v.string(), name: v.string(), ...launchFields });

/** The most of a task's output a machine's report carries: its end. */
export const MACHINE_REPORT_OUTPUT_BYTES = 64 * 1024;

/**
 * What a machine started by `createMachine` posts, once, to its spec's `report.url` when its task's container exits or
 * never starts: the worker id it was created as, the secret its spec carried, the container's exit code (null when it
 * never ran or was stopped at its deadline), whether it was stopped at its `timeoutSeconds`, and the last
 * `MACHINE_REPORT_OUTPUT_BYTES` of what it printed, base64. The machine itself sends it, from outside the task's
 * container; the connector neither receives nor keeps it.
 */
export const machineReport = v.object({
  worker: v.string(),
  secret: v.string(),
  exitCode: v.union(v.number(), v.null()),
  timedOut: v.boolean(),
  outputBase64: v.string(),
});

/**
 * What `createMachine` starts: a worker's launch fields, and where and with what secret the machine posts its
 * `machineReport`. The secret goes onto the machine alone: never into a log, a stored record or an answer. Here
 * `timeoutSeconds` only has the machine stop its container at the deadline and report `timedOut`: removing the machine
 * is its caller's, through `destroyMachine`.
 */
const machineSpec = v.object({ ...launchFields, report: v.object({ url: v.string(), secret: v.string() }) });

/**
 * A machine as its compute system shows it now, with nothing a connector would have to store: `stopped` once the machine
 * is off but not yet removed, and `resources`, how many of the system's resources carry the machine's label (the
 * machine, its network guard, its tag), so more than 0 is something still there to remove.
 */
const machineView = v.object({
  /**
   * The `<pool>/<name>` worker id its caller chose, in `getMachine` and `listMachines` alike. A label derived from it (a
   * hash, say) can't be turned back into it, so a connector keeps the id itself somewhere its system shows, such as the
   * machine's name or a tag of its own.
   */
  id: v.string(),
  state: v.union(v.literal("starting"), v.literal("running"), v.literal("stopped")),
  resources: v.number(),
  createdAt: v.number(),
});

/** Nothing the connector made for a machine is left: a listing of its label found none. */
const gone = v.object({ status: v.literal("gone") });

const workerResource = v.object({
  id: v.string(),
  pool: v.string(),
  name: v.string(),
  /** The container image the worker is configured to run; omitted on records written before image tracking. */
  image: v.optional(v.string()),
  state: workerState,
  /** The container's exit code; null until it has exited, and for a worker that timed out. */
  exitCode: v.union(v.number(), v.null()),
  /** The end of what the task printed, at most 64 KiB; null until it has ended. */
  output: v.union(v.string(), v.null()),
  /**
   * How many machines the compute system itself shows for this worker, read from the system when the worker is
   * read: 1 while it runs, 0 once its machine is gone. More than 0 after it ended is a machine still costing money.
   */
  machines: v.number(),
  createdAt: v.number(),
  endedAt: v.union(v.number(), v.null()),
});

const runInPool = {
  ...OPERATION_DEFAULTS,
  requires: "run",
  authorizeOn: "createdIn",
} as const satisfies Omit<OperationDefinition, "args" | "returns">;

const filesystemResource = v.object({
  id: v.string(),
  pool: v.string(),
  name: v.string(),
  sizeGib: v.number(),
  region: v.string(),
  state: v.union(v.literal("creating"), v.literal("ready")),
});

// The connector checks ownership of this worker against `owner` (e.g. `"workflow:<name>"`). A second grant on the worker would defeat the pool binding.
const workerTarget = { worker: workerResource.fields.id, owner: v.string() };

/**
 * Compute provides workers that run a container image on a dedicated machine and filesystems they can share.
 * Workers with `timeoutSeconds` omitted stay running persistently until their container exits or `remove` is called,
 * and are never changed in place: a caller drains one and starts another. Workers with `timeoutSeconds` set are
 * stopped and removed once their deadline passes. The result stays readable through `get` after the machine is gone.
 */
export const compute = defineResourceProvider({
  kind: "compute",
  resourceTypes: {
    worker: defineResourceType({
      module: "workers",
      label: "Workers",
      description: "Dedicated machines that run a container image persistently or with an optional timeout",
      spec: workerSpec,
      resource: workerResource,
      /**
       * Nothing (0.8.0): a worker is never changed in place. A stateless connector keeps no launch config to roll a machine
       * with, so a caller drains a worker and starts another. The abstract still has every resource type answer `update`,
       * which for a worker now changes nothing.
       */
      changes: v.object({}),
      parent: v.object({ pool: v.string() }),
      id: pooledId,
      createdIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (spec, { parts }) => ({
          ...spec,
          pool: parts.pool,
          filesystems: spec.filesystems.map(({ readOnly = false, ...mount }) => ({ ...mount, readOnly })),
        }),
      },
      listedIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (parent, { parts }) => ({ ...parent, pool: parts.pool }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["run", "administer"],
      permissionCapabilities: {
        run: [
          "Start persistent or timed container workers in a pool",
          "Read worker state, exit code, and output",
          "Stop workers and remove their dedicated machines",
          "List the machines started in a pool for one deployment",
        ],
        administer: ["List workers in a pool"],
      },
      requires: { create: "run", get: "run", list: "administer", update: "administer", remove: "run" },
      operations: {
        createBound: {
          ...runInPool,
          args: { spec: workerSpec, owner: v.string() },
          returns: ensuredOf(workerResource),
        },
        getBound: {
          ...runInPool,
          args: workerTarget,
          returns: v.union(v.object({ status: v.literal("found"), resource: workerResource }), missing, refused),
        },
        removeBound: {
          ...runInPool,
          args: workerTarget,
          returns: v.union(v.object({ status: v.literal("removed") }), missing, personNeeded, refused),
        },
        /**
         * The stateless machine contract (0.8.0): the caller keeps the machine's run (its deadline, report and output),
         * and the connector keeps nothing of it. `id` is the pool, `worker` the `<pool>/<name>` the caller chose and never
         * reuses, and `deployment` the caller's own deployment. The connector derives one label from the organization,
         * `deployment` and `worker`, and puts it on every resource it makes for the machine from that resource's first
         * moment, so the label finds the machine again with nothing stored, and two deployments of one organization never
         * see each other's machines. The contract prescribes no form for the label: a connector keeps whatever its system
         * allows, so long as the machine is found again from the organization, `deployment` and `worker` alone.
         *
         * `createMachine` answers the machine the label already finds, if any, so it never makes a second. It makes the
         * machine's network guard before the machine. `refused` promises that nothing carrying the label is left; a
         * connector that can't promise that fails instead. `account` is the connection's cloud account or team id,
         * exactly the `account.id` that `connection:forOrganization` gives for the connection: the caller keeps it and
         * compares the two, so it can destroy the machine through another of its connections to that account once this one
         * is gone.
         */
        createMachine: {
          ...runInPool,
          args: { worker: v.string(), deployment: v.string(), spec: machineSpec },
          returns: v.union(v.object({ status: v.literal("created"), machine: machineView, account: v.string() }), refused),
        },
        /**
         * The machine as its system shows it, with the connection's cloud `account`, as `createMachine` answers it, so a caller
         * whose create lost its answer still learns it; or `gone` once a listing of its label finds nothing.
         */
        getMachine: {
          ...runInPool,
          args: { worker: v.string(), deployment: v.string() },
          returns: v.union(v.object({ status: v.literal("found"), machine: machineView, account: v.string() }), gone, refused),
        },
        /**
         * Removes everything carrying the machine's label. `gone` only once a listing shows none is left, so it is also
         * the answer for a machine already gone; `pending` when something is left, with why.
         */
        destroyMachine: {
          ...runInPool,
          args: { worker: v.string(), deployment: v.string() },
          returns: v.union(gone, v.object({ status: v.literal("pending"), reason: v.string() }), refused),
        },
        /** Every machine this connector made for the organization and `deployment` in the pool that is still there. */
        listMachines: {
          ...runInPool,
          args: { deployment: v.string() },
          returns: v.union(v.object({ status: v.literal("listed"), machines: v.array(machineView) }), refused),
        },
      },
    }),
    filesystem: defineResourceType({
      module: "filesystems",
      label: "Filesystems",
      description: "Filesystems that workers can mount and share",
      spec: v.object({ pool: v.string(), name: v.string(), sizeGib: v.number(), region: v.string() }),
      resource: filesystemResource,
      /** Connectors may grow a filesystem but must never shrink it. */
      changes: v.object({ sizeGib: v.optional(v.number()) }),
      parent: v.object({ pool: v.string() }),
      id: pooledId,
      createdIn: {
        id: pooledId,
        readId: ({ pool, name }) => pooledId.fromParts({ pool, name }),
        write: (spec, { parts }) => ({ ...spec, pool: parts.pool, name: parts.name }),
      },
      listedIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (parent, { parts }) => ({ ...parent, pool: parts.pool }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["mount", "administer"],
      permissionCapabilities: {
        mount: ["Mount the filesystem into workers", "Read filesystem size, region, and state"],
        administer: ["Create and list shared filesystems in a pool", "Grow an existing filesystem's size", "Delete filesystems"],
      },
      // A mount names the share by `<pool>/<name>`, which another share can be given later, so it is pinned to the share's id.
      pinnedPermissions: ["mount"],
      requires: { create: "administer", get: "mount", list: "administer", update: "administer", remove: "administer" },
      /**
       * What an organization's deploy runs for a filesystem its manifest declares with a size and region: `id` names where
       * the filesystem is (`<pool>/<name>`), and the connector finds the one there or, where there is none, makes it. So
       * a deploy repeated, retried or run after a lost answer finds the filesystem it made and makes no second one; where
       * the connector can't tell which filesystem `id` is, it refuses. It never resizes, moves or removes one. `ready`
       * names the filesystem's immutable id, which the organization pins the workflows' bindings of it to.
       */
      setup: {
        ...SETUP_DEFAULTS,
        requires: "administer",
        authorizeOn: "createdIn",
        resourceArguments: [],
        args: { sizeGib: v.number(), region: v.string() },
        returns: ensuredOf(v.object({ ...filesystemResource.fields, immutableId: v.string() })),
      },
      operations: {},
    }),
  },
});

/** The functions a compute connector exposes, as the build checks them. */
export type ComputeComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof compute, Name>;
