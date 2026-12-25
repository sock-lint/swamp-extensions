import { assertEquals } from "jsr:@std/assert@1";
import { _internal } from "./plex.ts";

const { parseAptPolicy } = _internal;

Deno.test("parseAptPolicy: update available", () => {
  const out = `plexmediaserver:
  Installed: 1.43.1.10611-1e34174b1
  Candidate: 1.43.2.10687-563d026ea
  Version table:`;
  assertEquals(parseAptPolicy(out), {
    installed: "1.43.1.10611-1e34174b1",
    candidate: "1.43.2.10687-563d026ea",
  });
});

Deno.test("parseAptPolicy: up to date", () => {
  const out = `plexmediaserver:
  Installed: 1.43.2.10687-563d026ea
  Candidate: 1.43.2.10687-563d026ea`;
  const r = parseAptPolicy(out);
  assertEquals(r.installed, r.candidate);
});

Deno.test("parseAptPolicy: not installed", () => {
  const out = `plexmediaserver:
  Installed: (none)
  Candidate: 1.43.2.10687-563d026ea`;
  assertEquals(parseAptPolicy(out).installed, "");
});

Deno.test("parseAptPolicy: garbage", () => {
  assertEquals(parseAptPolicy("N: Unable to locate package"), {
    installed: "",
    candidate: "",
  });
});
