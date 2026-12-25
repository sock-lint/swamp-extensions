import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { model } from "./pbs.ts";

const check = model.methods.check;
const timestamp = "2026-11-09T16:00:00Z";
const clusterInventory = {
  summaries: [{ qemuCount: 1, lxcCount: 1, timestamp }],
  guests: [
    { kind: "qemu", vmid: 101, name: "guest-a", status: "running", timestamp },
    { kind: "lxc", vmid: 102, name: "guest-b", status: "stopped", timestamp },
  ],
};

Deno.test("PBS check reuses complete cluster inventory and keeps the legacy check compatible", async () => {
  const paths: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      switch (path) {
        case "/api2/json/cluster/resources":
          return Response.json({
            data: clusterInventory.guests.map(({ kind, ...guest }) => ({
              type: kind,
              ...guest,
            })),
          });
        case "/api2/json/admin/datastore/test/groups":
          return Response.json({
            data: [{
              "backup-type": "vm",
              "backup-id": "101",
              "backup-count": 1,
              "last-backup": Math.floor(Date.now() / 1000),
            }],
          });
        case "/api2/json/admin/datastore/test/status":
          return Response.json({ data: { used: 5, total: 10 } });
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  const baseUrl = `http://127.0.0.1:${server.addr.port}`;
  const globalArgs = model.globalArguments.parse({
    pbsBaseUrl: baseUrl,
    pbsTokenId: "fixture@pbs!read",
    pbsTokenSecret: "fixture-secret",
    datastore: "test",
  });
  const data = new Map<string, Record<string, unknown>>();
  const writeResource = (
    _spec: string,
    name: string,
    body: Record<string, unknown>,
  ) => {
    data.set(name, body);
    return Promise.resolve(name);
  };
  try {
    await check.execute(check.arguments.parse({ clusterInventory }), {
      globalArgs,
      writeResource,
    });
    assertEquals(paths, [
      "/api2/json/admin/datastore/test/groups",
      "/api2/json/admin/datastore/test/status",
    ]);
    assertEquals(data.get("summary")?.freshCount, 1);
    assertEquals(data.get("summary")?.missingCount, 1);
    assertEquals(data.get("status")?.guests, [
      {
        vmid: 101,
        name: "guest-a",
        type: "qemu",
        status: "running",
        ageHours: 0,
        backupCount: 1,
        classification: "fresh",
      },
      {
        vmid: 102,
        name: "guest-b",
        type: "lxc",
        status: "stopped",
        ageHours: null,
        backupCount: null,
        classification: "missing",
      },
    ]);

    const sameRunGuests = data.get("status")?.guests;
    paths.length = 0;
    await check.execute(check.arguments.parse({}), {
      globalArgs: {
        ...globalArgs,
        pveBaseUrl: baseUrl,
        pveTicket: "fixture-ticket",
        pveCsrfToken: "fixture-csrf",
      },
      writeResource,
    });
    assertEquals(paths[0], "/api2/json/cluster/resources");
    assertEquals(data.get("status")?.guests, sameRunGuests);
  } finally {
    await server.shutdown();
  }
});

Deno.test("PBS check refuses missing, partial, or mixed inventory", async () => {
  const globalArgs = model.globalArguments.parse({
    pbsBaseUrl: "https://invalid.example",
    pbsTokenId: "fixture@pbs!read",
    pbsTokenSecret: "fixture-secret",
    datastore: "test",
  });
  const context = {
    globalArgs,
    writeResource: () => Promise.reject(new Error("unexpected write")),
  };
  assertThrows(() =>
    check.arguments.parse({
      clusterInventory: { ...clusterInventory, summaries: [] },
    })
  );
  assertThrows(() =>
    check.arguments.parse({
      clusterInventory: { ...clusterInventory, guests: [] },
    })
  );
  await assertRejects(
    () => check.execute(check.arguments.parse({}), context),
    Error,
    "requires cluster inventory",
  );
  await assertRejects(
    () =>
      check.execute(
        check.arguments.parse({
          clusterInventory: {
            ...clusterInventory,
            guests: [clusterInventory.guests[0]],
          },
        }),
        context,
      ),
    Error,
    "inventory is incomplete",
  );
  for (
    const guest of [
      clusterInventory.guests[0],
      { ...clusterInventory.guests[1], timestamp: "2026-11-09T15:59:00Z" },
    ]
  ) {
    await assertRejects(
      () =>
        check.execute(
          check.arguments.parse({
            clusterInventory: {
              ...clusterInventory,
              guests: [clusterInventory.guests[0], guest],
            },
          }),
          context,
        ),
      Error,
      "one consistent cluster inventory snapshot",
    );
  }
});
