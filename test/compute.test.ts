import { describe, expect, expectTypeOf, test } from "bun:test";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { Option, Result, Schema } from "effect";
import { extractResourceProviderManifest, ResourceProviderManifestSchema, validateResourceProvider } from "jive-abstract-resource-provider";
import * as providerModule from "../src/index";
import { compute, MACHINE_REPORT_OUTPUT_BYTES, machineReport, type ComputeComponentApi } from "../src/index";

const { worker, filesystem } = compute.resourceTypes;

/** What a listing under a parent is decided on. */
const placeListed = <Place extends object>(listed: Place | "everything"): Place =>
  listed === "everything" ? expect.unreachable("the type is listed under a parent") : listed;

const pool = { id: "decomp", reach: "decomp", parts: { pool: "decomp" } };

describe("worker and filesystem ids", () => {
  test.each([
    { name: "a pool and a name", parsed: { id: "decomp/run-12-compile", reach: "decomp", parts: { pool: "decomp", name: "run-12-compile" } } },
    { name: "one character each", parsed: { id: "a/b", reach: "a", parts: { pool: "a", name: "b" } } },
  ])("$name parse into the pool the reach names", ({ parsed }) => {
    expect(worker.id.parseId(parsed.id)).toEqual(Option.some(parsed));
    expect(filesystem.id.parseId(parsed.id)).toEqual(Option.some(parsed));
  });

  test.each([
    { name: "no pool", text: "run-12" },
    { name: "a third part", text: "decomp/run/12" },
    { name: "capitals, which machine names would fold", text: "Decomp/run" },
    { name: "a leading dash", text: "decomp/-run" },
    { name: "a trailing dash", text: "decomp/run-" },
    { name: "a dot", text: "decomp/run.1" },
    { name: "41 characters", text: `decomp/${"a".repeat(41)}` },
    { name: "every resource", text: "decomp/*" },
  ])("$name is refused", ({ text }) => {
    expect(worker.id.parseId(text)).toEqual(Option.none());
    expect(filesystem.id.parseId(text)).toEqual(Option.none());
  });
});

const persistentWorkerSpec = {
  pool: "decomp",
  name: "warm-1",
  image: "ghcr.io/acme/worker:1",
  command: [],
  environment: {},
  cpus: 4,
  memoryGib: 8,
  filesystems: [],
  network: { kind: "none" as const },
};

const workerSpec = {
  ...persistentWorkerSpec,
  name: "run-1",
  image: "ghcr.io/acme/step:1",
  timeoutSeconds: 600,
};

describe("where a resource is created", () => {
  test("a grant of run on a pool lets its holder start persistent and timed workers there", () => {
    expect(worker.createdIn.readId(persistentWorkerSpec)).toEqual(Option.some(pool));
    expect(worker.createdIn.write(persistentWorkerSpec, pool)).toEqual(persistentWorkerSpec);
    expect(worker.createdIn.readId(workerSpec)).toEqual(Option.some(pool));
    expect(worker.createdIn.write(workerSpec, pool)).toEqual(workerSpec);
  });

  test("a filesystem is made at its own id", () => {
    const spec = { pool: "decomp", name: "compiler-cache", sizeGib: 50, region: "atl1" };
    const parsed = { id: "decomp/compiler-cache", reach: "decomp", parts: { pool: "decomp", name: "compiler-cache" } };
    expect(filesystem.createdIn.readId(spec)).toEqual(Option.some(parsed));
  });
});

describe("workers bound to one pool", () => {
  test("every bound and machine operation requires run on the creation pool alone, and the bound ones take an owner", () => {
    expect(Object.keys(worker.operations).sort()).toEqual([
      "createBound",
      "createMachine",
      "destroyMachine",
      "getBound",
      "getMachine",
      "listMachines",
      "removeBound",
    ]);
    for (const operation of Object.values(worker.operations)) {
      expect(operation).toMatchObject({ requires: "run", authorizeOn: "createdIn", idArguments: [] });
    }
    expect(worker.createdIn.id.parseId("decomp")).toEqual(Option.some(pool));
    expect(worker.createdIn.id.parseId("decomp/run-1")).toEqual(Option.none());
    expect(worker.createdIn.id.parseId("*")).toEqual(Option.none());
    expect(Object.keys(worker.operations.createBound.args).sort()).toEqual(["owner", "spec"]);
    expect(worker.operations.createBound.args.spec).toBe(worker.spec);
    expect(worker.operations.createBound.args.owner).toMatchObject({ kind: "string", isOptional: "required" });
    for (const operation of [worker.operations.getBound, worker.operations.removeBound]) {
      expect(Object.keys(operation.args).sort()).toEqual(["owner", "worker"]);
      expect(operation.args.worker).toMatchObject({ kind: "string", isOptional: "required" });
      expect(operation.args.owner).toMatchObject({ kind: "string", isOptional: "required" });
    }
    expect(filesystem.operations).toEqual({});
  });

  test("the bound API adds a pool ID and owner to create and a separate worker ID and owner to get and remove", () => {
    type Workers = ComputeComponentApi["workers"];
    type Caller = { holder: string; organization: string };
    type Target = { connection: string; caller: Caller; id: string; worker: string; owner: string };
    expectTypeOf<FunctionArgs<Workers["createBound"]>>().toEqualTypeOf<{
      connection: string;
      caller: Caller;
      id: string;
      spec: FunctionArgs<Workers["create"]>["spec"];
      owner: string;
    }>();
    expectTypeOf<FunctionArgs<Workers["getBound"]>>().toEqualTypeOf<Target>();
    expectTypeOf<FunctionArgs<Workers["removeBound"]>>().toEqualTypeOf<Target>();
    expectTypeOf<FunctionReturnType<Workers["createBound"]>>().toEqualTypeOf<FunctionReturnType<Workers["create"]>>();
    expectTypeOf<FunctionReturnType<Workers["getBound"]>>().toEqualTypeOf<FunctionReturnType<Workers["get"]>>();
    expectTypeOf<FunctionReturnType<Workers["removeBound"]>>().toEqualTypeOf<FunctionReturnType<Workers["remove"]>>();
  });
});

describe("the stateless machine contract", () => {
  const { createMachine, getMachine, destroyMachine, listMachines } = worker.operations;

  test("each operation names the machine by the worker id its caller chose and the caller's deployment", () => {
    expect(Object.keys(createMachine.args).sort()).toEqual(["deployment", "spec", "worker"]);
    for (const operation of [getMachine, destroyMachine]) expect(Object.keys(operation.args).sort()).toEqual(["deployment", "worker"]);
    expect(Object.keys(listMachines.args)).toEqual(["deployment"]);
    for (const operation of [createMachine, getMachine, destroyMachine, listMachines]) {
      expect(operation.args.deployment).toMatchObject({ kind: "string", isOptional: "required" });
    }
  });

  test("a machine's spec is a worker's launch fields and where its report goes, with no pool, name or owner", () => {
    const fields = createMachine.args.spec.fields;
    expect(Object.keys(fields).sort()).toEqual(["command", "cpus", "environment", "filesystems", "image", "memoryGib", "network", "report", "timeoutSeconds"]);
    expect(fields.timeoutSeconds).toBe(worker.spec.fields.timeoutSeconds);
    expect(fields.filesystems).toBe(worker.spec.fields.filesystems);
    expect(Object.keys(fields.report.fields).sort()).toEqual(["secret", "url"]);
  });

  test("the connector answers only what its system shows: no exit code, output, owner or end", () => {
    type Workers = ComputeComponentApi["workers"];
    type Machine = { id: string; state: "starting" | "running" | "stopped"; resources: number; createdAt: number };
    type Refused = { status: "refused"; reason: string };
    expectTypeOf<FunctionReturnType<Workers["createMachine"]>>().toEqualTypeOf<{ status: "created"; machine: Machine; account: string } | Refused>();
    type Found = { status: "found"; machine: Machine; account: string };
    expectTypeOf<FunctionReturnType<Workers["getMachine"]>>().toEqualTypeOf<Found | { status: "gone" } | Refused>();
    expectTypeOf<FunctionReturnType<Workers["destroyMachine"]>>().toEqualTypeOf<{ status: "gone" } | { status: "pending"; reason: string } | Refused>();
    expectTypeOf<FunctionReturnType<Workers["listMachines"]>>().toEqualTypeOf<{ status: "listed"; machines: Array<Machine> } | Refused>();
  });

  test("the report a machine posts carries its worker id, its secret, how it ended and the end of its output", () => {
    expect(Object.keys(machineReport.fields).sort()).toEqual(["exitCode", "outputBase64", "secret", "timedOut", "worker"]);
    expect(machineReport.fields.exitCode).toMatchObject({ kind: "union" });
    expect(MACHINE_REPORT_OUTPUT_BYTES).toBe(64 * 1024);
  });
});

describe("worker timeout, and no in-place update", () => {
  test("timeoutSeconds is optional on worker spec so persistent workers run without expiry", () => {
    expect(worker.spec.fields.timeoutSeconds).toMatchObject({ kind: "float64", isOptional: "optional" });
    expect(worker.resource.fields.image).toMatchObject({ kind: "string", isOptional: "optional" });
  });

  test("a worker is never changed in place: its changes hold nothing, so a stateless connector keeps no launch config", () => {
    expect(Object.keys(worker.changes.fields)).toEqual([]);
  });
});

describe("worker filesystem mounts", () => {
  test("compute exposes workers and filesystems", () => {
    expect(Object.keys(compute.resourceTypes).sort()).toEqual(["filesystem", "worker"]);
    expect(filesystem).toMatchObject({ module: "filesystems", label: "Filesystems" });
  });

  test("the worker requires a list of filesystem ids and paths with optional read-only and immutableId fields", () => {
    const mounts = worker.spec.fields.filesystems;
    expect(mounts).toMatchObject({ kind: "array", isOptional: "required" });
    expect(Object.keys(mounts.element.fields).sort()).toEqual(["filesystem", "immutableId", "path", "readOnly"]);
    expect(mounts.element.fields).toMatchObject({
      filesystem: { kind: "string", isOptional: "required" },
      path: { kind: "string", isOptional: "required" },
      readOnly: { kind: "boolean", isOptional: "optional" },
      immutableId: { kind: "string", isOptional: "optional" },
    });
  });

  test("create defaults each mount to read-write and preserves explicit access modes and immutable ids", () => {
    const inputs = { filesystem: "decomp/inputs", path: "/inputs", readOnly: true, immutableId: "vol-inputs-1" };
    const cache = { filesystem: "decomp/cache", path: "/cache", immutableId: "vol-cache-2" };
    const outputs = { filesystem: "decomp/outputs", path: "/outputs", readOnly: false };
    const spec = { ...workerSpec, filesystems: [{ ...inputs }, cache, { ...outputs }] };
    expect(worker.createdIn.write(spec, pool).filesystems).toEqual([inputs, { ...cache, readOnly: false }, outputs]);
  });
});

describe("permissions", () => {
  test.each([
    { type: worker, name: "worker" },
    { type: filesystem, name: "filesystem" },
  ])("every function of a $name needs a permission it declares", ({ type }) => {
    for (const permission of Object.values(type.requires)) expect(type.permissions).toContain(permission);
  });

  test("only get requires mount on a filesystem", () => {
    expect(filesystem.permissions).toEqual(["mount", "administer"]);
    expect(filesystem.requires).toEqual({
      create: "administer",
      get: "mount",
      list: "administer",
      update: "administer",
      remove: "administer",
    });
  });

  test("only a filesystem's mounts are pinned to the share's immutable id", () => {
    expect(filesystem.pinnedPermissions).toEqual(["mount"]);
    expect(worker.pinnedPermissions).toEqual([]);
  });

  test("running a worker never needs administering the pool, and listing does", () => {
    expect(worker.permissions).toEqual(["run", "administer"]);
    expect(worker.requires).toEqual({
      create: "run",
      get: "run",
      list: "administer",
      update: "administer",
      remove: "run",
    });
  });

  test("every resource type declares non-empty permissionCapabilities covering all of its permissions", () => {
    for (const resourceType of Object.values(compute.resourceTypes)) {
      const capabilities: Readonly<Record<string, ReadonlyArray<string>>> = resourceType.permissionCapabilities;
      const entries = Object.entries(capabilities);
      expect(entries.map(([permission]) => permission)).toEqual([...resourceType.permissions]);
      for (const [, bullets] of entries) {
        expect(bullets.length).toBeGreaterThan(0);
        for (const bullet of bullets) expect(bullet.trim().length).toBeGreaterThan(0);
      }
    }

    expect(worker.permissionCapabilities).toEqual({
      run: [
        "Start persistent or timed container workers in a pool",
        "Read worker state, exit code, and output",
        "Stop workers and remove their dedicated machines",
        "List the machines started in a pool for one deployment",
      ],
      administer: ["List workers in a pool"],
    });
    expect(filesystem.permissionCapabilities).toEqual({
      mount: ["Mount the filesystem into workers", "Read filesystem size, region, and state"],
      administer: ["Create and list shared filesystems in a pool", "Grow an existing filesystem's size", "Delete filesystems"],
    });
  });
});

describe("a filesystem's setup", () => {
  const setup = Option.getOrThrow(filesystem.setup);

  test("takes the place the filesystem is made in, with a size and a region it can't do without, and needs administer there", () => {
    expect(setup).toMatchObject({ requires: "administer", authorizeOn: "createdIn", resourceArguments: [] });
    expect(filesystem.createdIn.id).toBe(filesystem.id);
    expect(Object.keys(setup.args).sort()).toEqual(["region", "sizeGib"]);
    expect(setup.args).toMatchObject({
      sizeGib: { kind: "float64", isOptional: "required" },
      region: { kind: "string", isOptional: "required" },
    });
  });

  test("answers the filesystem it found or made with the immutable id a binding of it is pinned to", () => {
    type Setup = ComputeComponentApi["filesystems"]["setup"];
    type Made = Extract<FunctionReturnType<Setup>, { status: "ready" }>["resource"];
    expectTypeOf<Made>().toEqualTypeOf<{
      id: string;
      pool: string;
      name: string;
      sizeGib: number;
      region: string;
      state: "creating" | "ready";
      immutableId: string;
    }>();
    expectTypeOf<Pick<FunctionArgs<Setup>, "id" | "sizeGib" | "region">>().toEqualTypeOf<{ id: string; sizeGib: number; region: string }>();
  });

  test("a worker has none", () => {
    expect(worker.setup).toEqual(Option.none());
  });
});

describe("jive-abstract-resource-provider contract validation", () => {
  const source = { packageName: "jive-resource-provider-compute", maybeConfiguredKind: Option.none() };

  test("extractResourceProviderManifest discovers compute as the single provider export", () => {
    const manifest = Result.getOrThrow(extractResourceProviderManifest({ ...source, entry: providerModule }));
    expect(manifest.kind).toBe("compute");
    expect(manifest.exportName).toBe("compute");
    expect(manifest.resourceTypes.map(({ name, module, idParts }) => ({ name, module, idParts }))).toEqual([
      { name: "worker", module: "workers", idParts: Option.some(["pool", "name"]) },
      { name: "filesystem", module: "filesystems", idParts: Option.some(["pool", "name"]) },
    ]);
    const operations = manifest.resourceTypes.flatMap(({ operations }) => operations);
    expect(operations.map(({ name, requires, authorizeAt }) => ({ name, requires, authorizeAt }))).toEqual([
      { name: "createBound", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "getBound", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "removeBound", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "createMachine", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "getMachine", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "destroyMachine", requires: "run", authorizeAt: Option.some("createdIn") },
      { name: "listMachines", requires: "run", authorizeAt: Option.some("createdIn") },
    ]);

    const setups = manifest.resourceTypes.map(({ name, setup }) => ({
      name,
      setup: Option.map(setup, ({ requires, authorizeAt, resourceArguments }) => ({ requires, authorizeAt, resourceArguments })),
    }));
    expect(setups).toEqual([
      { name: "worker", setup: Option.none() },
      { name: "filesystem", setup: Option.some({ requires: "administer", authorizeAt: Option.some("createdIn"), resourceArguments: [] }) },
    ]);

    const published = Schema.encodeSync(ResourceProviderManifestSchema)(manifest);
    expect(Schema.decodeUnknownSync(ResourceProviderManifestSchema, { onExcessProperty: "error" })(published)).toEqual(manifest);

    expect(manifest.resourceTypes.map(({ name, permissionCapabilities }) => ({ name, permissionCapabilities }))).toEqual([
      { name: "worker", permissionCapabilities: Option.some(worker.permissionCapabilities) },
      { name: "filesystem", permissionCapabilities: Option.some(filesystem.permissionCapabilities) },
    ]);
    expect(published.resourceTypes.map((rt) => ({ name: rt.name, permissionCapabilities: Option.fromUndefinedOr(rt.permissionCapabilities) }))).toEqual([
      { name: "worker", permissionCapabilities: Option.some(worker.permissionCapabilities) },
      { name: "filesystem", permissionCapabilities: Option.some(filesystem.permissionCapabilities) },
    ]);
  });

  test("validateResourceProvider succeeds directly on compute", () => {
    const validated = validateResourceProvider({ ...source, provider: compute, exportName: "compute" });
    expect(Result.isSuccess(validated)).toBe(true);
  });
});

describe("what a grant on a pool, a worker or a filesystem is checked against", () => {
  const cache = { id: "decomp/cache", reach: "decomp", parts: { pool: "decomp", name: "cache" } };
  const filesystemSpec = { pool: "decomp", name: "cache", sizeGib: 50, region: "atl1" };
  const badNames = ["", "*", "..", "Decomp", "-decomp", "decomp-", "de.comp", "de comp", "decomp/run", "a".repeat(41)];

  test("the parts of an id give the same id back", () => {
    expect(worker.id.parseId("decomp/cache")).toEqual(Option.some(cache));
    expect(worker.id.fromParts(cache.parts)).toEqual(Option.some(cache));
    expect(filesystem.id.fromParts(cache.parts)).toEqual(Option.some(cache));
  });

  test("a pool or a name no resource can have is refused, wherever it says which one is meant", () => {
    for (const name of badNames) {
      expect(worker.id.fromParts({ pool: name, name: "run" })).toEqual(Option.none());
      expect(worker.id.fromParts({ pool: "decomp", name })).toEqual(Option.none());
      expect(worker.createdIn.readId({ ...workerSpec, pool: name })).toEqual(Option.none());
      expect(placeListed(worker.listedIn).readId({ pool: name })).toEqual(Option.none());
      expect(filesystem.createdIn.readId({ ...filesystemSpec, pool: name })).toEqual(Option.none());
      expect(filesystem.createdIn.readId({ ...filesystemSpec, name })).toEqual(Option.none());
      expect(placeListed(filesystem.listedIn).readId({ pool: name })).toEqual(Option.none());
    }
  });

  test("a worker is started in, and workers and filesystems are listed under, the pool that was checked", () => {
    expect(worker.createdIn.write({ ...workerSpec, pool: "other" }, pool)).toEqual(workerSpec);
    for (const listedIn of [placeListed(worker.listedIn), placeListed(filesystem.listedIn)]) {
      expect(listedIn.id).toBe(worker.createdIn.id);
      expect(listedIn.readId({ pool: "decomp" })).toEqual(Option.some(pool));
      expect(listedIn.write({ pool: "other" }, pool)).toEqual({ pool: "decomp" });
    }
  });

  test("a filesystem is made at the id that was checked", () => {
    expect(filesystem.createdIn.id).toBe(filesystem.id);
    expect(filesystem.createdIn.readId(filesystemSpec)).toEqual(Option.some(cache));
    expect(filesystem.createdIn.write({ ...filesystemSpec, pool: "other", name: "other" }, cache)).toEqual(filesystemSpec);
  });

  test("no change gives a worker or a filesystem another id", () => {
    expect(worker.idAfterChanges(cache, {})).toBe("unchanged");
    expect(filesystem.idAfterChanges(cache, { sizeGib: 100 })).toBe("unchanged");
  });
});
